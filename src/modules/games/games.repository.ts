import { GameEndReason, Phase, Role } from "../../game/enums/enums";
import type { NightAction } from "../../game/interfaces/types";
import type {
  Game,
  GameParticipant,
  NightAction as NightActionRow,
  Prisma,
} from "../../generated/prisma/client";
import type { GameWithParticipants, ParticipantOwner } from "./games.interface";

// Every function here only reads or writes rows, using the transaction the
// service hands in. No decisions — the service owns the flow and the rules
// (decision record 2026-10-09, Q9).

// Only tells the caller which room to lock. Nothing else is read here,
// because the game may change while the caller waits for that lock.
export async function findRoomIdOfGame(
  tx: Prisma.TransactionClient,
  gameId: string,
): Promise<string | null> {
  const game = await tx.game.findUnique({
    where: { id: gameId },
    select: { roomId: true },
  });
  return game?.roomId ?? null;
}

// The game and everyone who has ever joined it, left or not. Called after
// the room lock is taken, so what it returns can be trusted for the checks.
export function findGameWithParticipants(
  tx: Prisma.TransactionClient,
  gameId: string,
): Promise<GameWithParticipants> {
  return tx.game.findUniqueOrThrow({
    where: { id: gameId },
    include: { participants: true },
  });
}

// Just the game row, for flows that don't need every player (the night
// confirm, 2026-10-24 Q1). Called after the room lock, like the one above.
export function findGame(
  tx: Prisma.TransactionClient,
  gameId: string,
): Promise<Game> {
  return tx.game.findUniqueOrThrow({ where: { id: gameId } });
}

// The requester's row in this game, left or not; the service decides whether
// it still counts. Only the ids that are set are matched: an empty id would
// otherwise match every row whose column is also empty (the same guard as
// participantBelongsTo). No ids at all finds nobody.
export async function findParticipantByRequester(
  tx: Prisma.TransactionClient,
  gameId: string,
  requester: ParticipantOwner,
): Promise<GameParticipant | null> {
  const idMatches: Prisma.GameParticipantWhereInput[] = [];
  if (requester.guestUserId !== null) {
    idMatches.push({ guestUserId: requester.guestUserId });
  }
  if (requester.userId !== null) {
    idMatches.push({ userId: requester.userId });
  }
  if (idMatches.length === 0) return null;

  return tx.gameParticipant.findFirst({
    where: { gameId, OR: idMatches },
  });
}

// One player by id, but only inside this game: the lookup key is the
// (gameId, id) pair, so a player from another game isn't found.
export function findParticipant(
  tx: Prisma.TransactionClient,
  gameId: string,
  participantId: string,
): Promise<GameParticipant | null> {
  return tx.gameParticipant.findUnique({
    where: { gameId_id: { gameId, id: participantId } },
  });
}

// updateMany with `phase <> GAME_OVER` (not update) so a game something
// else already ended is left alone instead of throwing or being overwritten.
export async function markGameAbandoned(
  tx: Prisma.TransactionClient,
  gameId: string,
): Promise<void> {
  await tx.game.updateMany({
    where: { id: gameId, phase: { not: Phase.GAME_OVER } },
    data: {
      phase: Phase.GAME_OVER,
      endReason: GameEndReason.ABANDONED,
      endedAt: new Date(),
    },
  });
}

// Saves already-dealt roles. One updateMany per role (at most 4 queries)
// instead of one update per player: same result, fewer round trips.
export async function saveParticipantRoles(
  tx: Prisma.TransactionClient,
  dealtParticipants: { id: string; role: Role }[],
): Promise<void> {
  for (const role of Object.values(Role)) {
    const participantIds = dealtParticipants
      .filter((participant) => participant.role === role)
      .map((participant) => participant.id);
    if (participantIds.length === 0) continue;
    await tx.gameParticipant.updateMany({
      where: { id: { in: participantIds } },
      data: { role },
    });
  }
}

// Moves the game out of the lobby. Starting also counts as activity, so the
// idle clock restarts here.
export function markGameStarted(
  tx: Prisma.TransactionClient,
  gameId: string,
): Promise<Game> {
  const now = new Date();
  return tx.game.update({
    where: { id: gameId },
    data: { phase: Phase.ROLE_REVEAL, startedAt: now, lastActivityAt: now },
  });
}

// The night begins, with its deadline. Round stays as it is: round 1 is the
// first night, and later rounds are bumped when a day ends (Task 10). The
// service works out phaseEndsAt; the repository only writes it.
export function markNightStarted(
  tx: Prisma.TransactionClient,
  gameId: string,
  phaseEndsAt: Date,
): Promise<Game> {
  return tx.game.update({
    where: { id: gameId },
    data: { phase: Phase.NIGHT, phaseEndsAt, lastActivityAt: new Date() },
  });
}

// This player's confirm for this night, if they've already sent one.
export function findNightAction(
  tx: Prisma.TransactionClient,
  gameId: string,
  round: number,
  actorId: string,
): Promise<NightActionRow | null> {
  return tx.nightAction.findUnique({
    where: { gameId_round_actorId: { gameId, round, actorId } },
  });
}

// Stores one confirm. Never updated afterwards: a confirm is final (Q1).
export async function insertNightAction(
  tx: Prisma.TransactionClient,
  gameId: string,
  round: number,
  action: NightAction,
): Promise<void> {
  await tx.nightAction.create({
    data: {
      gameId,
      round,
      actorId: action.actorId,
      type: action.type,
      targetId: action.targetId,
    },
  });
}

// Records that something happened in this game, so the idle clock restarts.
export async function touchGame(
  tx: Prisma.TransactionClient,
  gameId: string,
): Promise<void> {
  await tx.game.update({
    where: { id: gameId },
    data: { lastActivityAt: new Date() },
  });
}
