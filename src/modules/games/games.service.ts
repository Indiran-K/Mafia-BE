import { HttpStatus } from "../../common/enums/http-status.enum";
import { HttpException } from "../../common/exceptions";
import { lockOpenRoomById } from "../../db/room-lock";
import { runInTransaction, runReadOnly } from "../../db/transaction";
import {
  GameEndReason,
  NightActionType,
  Phase,
  PlayerStatus,
  Role,
  TargetStatus,
  Team,
} from "../../game/enums/enums";
import type {
  Investigation,
  NightAction,
} from "../../game/interfaces/types";
import {
  deadlineAfter,
  findWinner,
  isGameIdle,
  isPastDeadline,
} from "../../game/lifecycle/lifecycle";
import {
  NightActionVerdict,
  computeNightOutcome,
  hasEveryNightRoleActed,
  isMafia,
  playersOnNight,
  validateNightAction,
} from "../../game/night/night";
import { assignRoles, validateRoleMix } from "../../game/roles/roles";
import type {
  Game,
  GameParticipant,
  GameRound,
} from "../../generated/prisma/client";
import { findGuestByToken } from "../guests/guests.service";
import {
  DoctorNightOutcome,
  EndNightMode,
  EndNightStatus,
  LobbyExpiry,
  SubmitNightActionStatus,
} from "./games.enum";
import type {
  EndNightResult,
  MyNightResult,
  MyRole,
  ParticipantOwner,
  StartGameInput,
  SubmitNightActionInput,
  SubmitNightActionResult,
} from "./games.interface";
import {
  findGame,
  findGameRound,
  findGameWithParticipants,
  findInvestigations,
  findNightAction,
  findNightActions,
  findParticipant,
  findParticipantByRequester,
  findRoomIdOfGame,
  insertGameRound,
  insertNightAction,
  markDayStarted,
  markGameAbandoned,
  markGameOver,
  markGameStarted,
  markNightStarted,
  markParticipantKilled,
  saveParticipantRoles,
  touchGame,
} from "./games.repository";

// Thrown (409) only by the request that expires an idle lobby. Requests
// after it see a game that's simply over and get the normal "no game"
// message, with no lookup of why (decision record 2026-10-18
// validation/errors/DTOs, Q7–Q8). Shared by join and Begin.
export const GAME_ABANDONED_MESSAGE = "Game was abandoned.";

// True when this participant row belongs to this person, matching on
// whichever id the person has. The `!== null` guards are the point: an
// owner always has one id empty, and without them `null === null` would
// match a logged-in player to a guest's row (e.g. let them pass as a guest
// host). Shared by join (find your own row) and begin (check the host row).
// Lives in the service because it's the games module's own rule about its
// participant rows, not a game rule (decision record 2026-10-09, Q12).
export function participantBelongsTo(
  participant: Pick<GameParticipant, "guestUserId" | "userId">,
  owner: ParticipantOwner,
): boolean {
  return (
    (owner.guestUserId !== null &&
      participant.guestUserId === owner.guestUserId) ||
    (owner.userId !== null && participant.userId === owner.userId)
  );
}

// 404 shared by Begin and both night flows.
function gameNotFoundError(): HttpException {
  return new HttpException(HttpStatus.NOT_FOUND, "No game with that id.");
}

// 409: the game exists, but its state no longer allows a Begin.
function alreadyBegunError(): HttpException {
  return new HttpException(
    HttpStatus.CONFLICT,
    "This game has already begun or ended.",
  );
}

// 403 for an unknown token and for a real guest who isn't the host.
function notHostError(): HttpException {
  return new HttpException(
    HttpStatus.FORBIDDEN,
    "Only the host can begin the game.",
  );
}

// 409 when the phase isn't role reveal (or the room is closed).
function nightAlreadyStartedError(): HttpException {
  return new HttpException(
    HttpStatus.CONFLICT,
    "The night has already started.",
  );
}

// 409 when the game isn't at night (or its room is closed).
function notNightError(): HttpException {
  return new HttpException(HttpStatus.CONFLICT, "It isn't night.");
}

// 403 for an unknown token and for anyone not dealt into this game.
function notInGameError(): HttpException {
  return new HttpException(
    HttpStatus.FORBIDDEN,
    "You aren't playing in this game.",
  );
}

// 409 when a night's result is asked for before that night has ended (no
// round row saved yet).
function nightNotOverError(): HttpException {
  return new HttpException(HttpStatus.CONFLICT, "That night isn't over yet.");
}

// 403 for a private read the caller may not see. Generic on purpose: the
// text doesn't describe the permission rule (2026-10-24 Q18).
function notAllowedToSeeError(): HttpException {
  return new HttpException(HttpStatus.FORBIDDEN, "You can't see this.");
}

// "Begin the game" (decision record 2026-10-03, Q18). Works out who is
// asking, then runs every check in order inside one transaction that holds
// the room lock, so two Begins pressed at once can't both deal roles — the
// second waits, then sees the game is no longer in LOBBY. Every failure is
// thrown as an HttpException; the one that follows a write (the idle-lobby
// expiry) is thrown after the commit so the write isn't rolled back.
export async function startGame(input: StartGameInput): Promise<Game> {
  // Lookup only (Q19): an unknown token is nobody, so it can't be the host.
  // Answered before any transaction or lock, and no guest is created.
  const guest = await findGuestByToken(input.guestToken);
  if (!guest) throw notHostError();
  const requester = { guestUserId: guest.id, userId: guest.userId };

  const outcome = await runInTransaction(
    async (tx): Promise<Game | LobbyExpiry.GAME_ABANDONED> => {
      const roomId = await findRoomIdOfGame(tx, input.gameId);
      if (!roomId) throw gameNotFoundError();

      // A closed room has no lobby left to start.
      if (!(await lockOpenRoomById(tx, roomId))) throw alreadyBegunError();

      const game = await findGameWithParticipants(tx, input.gameId);
      // Expiry first, like every lobby write (Q18 decision 5).
      if (isGameIdle(game)) {
        await markGameAbandoned(tx, game.id);
        return LobbyExpiry.GAME_ABANDONED;
      }
      if (game.phase !== Phase.LOBBY) throw alreadyBegunError();

      // Only players still in the lobby get a role; anyone who left keeps a
      // null role. The host must be one of them.
      const presentParticipants = game.participants.filter(
        (participant) => participant.leftAt === null,
      );
      const host = presentParticipants.find(
        (participant) => participant.isHost,
      );
      if (!host || !participantBelongsTo(host, requester)) {
        throw notHostError();
      }

      const roleMix = roleMixOf(game);
      const mixCheck = validateRoleMix(roleMix, presentParticipants.length);
      if (!mixCheck.valid) {
        // The host sees validateRoleMix's own message, e.g. "Role mix
        // assigns 5 roles but the room has 4 players."
        throw new HttpException(
          HttpStatus.CONFLICT,
          mixCheck.reason ?? "Invalid role mix.",
        );
      }

      // The rule decides who gets which role; the repository only saves it.
      await saveParticipantRoles(tx, assignRoles(presentParticipants, roleMix));
      return markGameStarted(tx, game.id);
    },
  );

  // Thrown only now, after the commit, so the ABANDONED write stays saved.
  if (outcome === LobbyExpiry.GAME_ABANDONED) {
    throw new HttpException(HttpStatus.CONFLICT, GAME_ABANDONED_MESSAGE);
  }
  return outcome;
}

// The game row stores the mix as four count columns; validateRoleMix and
// assignRoles take it as one object keyed by role. This converts between
// them. The Record<Role, number> return type makes tsc fail if a new role is
// added to the schema and not mapped here. Also used by create room, whose
// setup has the same four fields.
export function roleMixOf(
  game: Pick<
    Game,
    "mafiaCount" | "detectiveCount" | "doctorCount" | "townCount"
  >,
): Record<Role, number> {
  return {
    [Role.MAFIA]: game.mafiaCount,
    [Role.DETECTIVE]: game.detectiveCount,
    [Role.DOCTOR]: game.doctorCount,
    [Role.TOWN]: game.townCount,
  };
}

// Role reveal → night (decision record 2026-10-11, Q10–Q12). No route: the
// reveal timer calls this once Socket.io exists, and tests call it now.
// Holds the room lock, so a timer firing twice still starts the night once.
// Sets the night's deadline (2026-10-24 Q6).
// Throws an HttpException when there is nothing to start.
export async function startNight(gameId: string): Promise<Game> {
  return runInTransaction(async (tx): Promise<Game> => {
    const roomId = await findRoomIdOfGame(tx, gameId);
    if (!roomId) throw gameNotFoundError();
    if (!(await lockOpenRoomById(tx, roomId))) throw nightAlreadyStartedError();

    const game = await findGameWithParticipants(tx, gameId);
    if (game.phase !== Phase.ROLE_REVEAL) throw nightAlreadyStartedError();
    const nightEndsAt = deadlineAfter(new Date(), game.nightLengthInSeconds);
    return markNightStarted(tx, gameId, nightEndsAt);
  });
}

// A night confirm (decision records 2026-10-11 Q1–Q6, Q9 and 2026-10-24 Q1,
// Q2, Q5). Checks run in the agreed order inside one transaction holding the
// room lock. It only saves the confirm; the controller asks endNight
// afterwards whether the night is over. Every failure is an HttpException.
export async function submitNightAction(
  input: SubmitNightActionInput,
): Promise<SubmitNightActionResult> {
  // An unknown token is nobody, so it isn't in the game. Answered before any
  // lock, and no guest is created (same as Begin, Q26).
  const guest = await findGuestByToken(input.guestToken);
  if (!guest) throw notInGameError();
  const requester = { guestUserId: guest.id, userId: guest.userId };

  return runInTransaction(async (tx): Promise<SubmitNightActionResult> => {
    // 1. The game exists.
    const roomId = await findRoomIdOfGame(tx, input.gameId);
    if (!roomId) throw gameNotFoundError();
    if (!(await lockOpenRoomById(tx, roomId))) throw notNightError();
    const game = await findGame(tx, input.gameId);

    // 2–3. It is night, and the night the phone means.
    if (game.phase !== Phase.NIGHT) throw notNightError();
    if (input.round !== game.round) {
      throw new HttpException(HttpStatus.CONFLICT, "That night is over.");
    }

    // The night's time hasn't run out (2026-10-24 Q5).
    if (isPastDeadline(game.phaseEndsAt)) {
      throw new HttpException(HttpStatus.CONFLICT, "Time is up.");
    }

    // 4–5. The requester is a dealt-in player still in the game, and alive.
    // The repository only finds the row; the service decides who counts
    // as "in the game" (2026-10-24 Q1).
    const actorRow = await findParticipantByRequester(tx, game.id, requester);
    if (!actorRow) throw notInGameError();

    const hasLeft = actorRow.leftAt !== null;
    const wasDealtIn = actorRow.role !== null;
    if (hasLeft || !wasDealtIn) throw notInGameError();

    if (actorRow.status !== PlayerStatus.ALIVE) {
      throw new HttpException(
        HttpStatus.FORBIDDEN,
        "Dead players don't act at night.",
      );
    }

    // 6–8. The pure rules: role fits, target valid, role target rules.
    // A confirm involves only the actor and the target, so only their rows
    // are loaded (2026-10-24 Q1). A skip has no target, and a self-target
    // is the actor's row. An unknown id or a player from another game isn't
    // found, so the rule answers "invalid target".
    // Known gap (Q1): the target's leftAt isn't checked. Harmless today, since
    // only lobby leavers have it and they have no role.
    const nightRows = [actorRow];
    const targetId = input.targetId;
    if (targetId !== null && targetId !== actorRow.id) {
      const targetRow = await findParticipant(tx, game.id, targetId);
      if (targetRow) nightRows.push(targetRow);
    }

    const players = playersOnNight(nightRows, game.round);
    const action: NightAction = {
      actorId: actorRow.id,
      type: input.type,
      targetId: input.targetId,
    };
    const verdict = validateNightAction(players, action);
    if (verdict === NightActionVerdict.ACTION_NOT_ALLOWED) {
      throw new HttpException(HttpStatus.FORBIDDEN, "Your role can't do that.");
    }
    if (verdict === NightActionVerdict.INVALID_TARGET) {
      throw new HttpException(
        HttpStatus.BAD_REQUEST,
        "You can't choose that player.",
      );
    }

    // The detective's answer, given straight away (Q15). Roles never change
    // during a game, so it's safe before the night ends. The target is
    // looked up again on purpose (2026-10-24 Q1): the rule returns only a
    // verdict, which keeps it simple to explain and test.
    const target = players.find((player) => player.id === action.targetId);
    const detectiveAnswer =
      action.type === NightActionType.INVESTIGATE && target
        ? isMafia(target)
        : null;

    // 9. A confirm is final (Q1). Has this player already confirmed tonight?
    // - No: save this one below (RECORDED).
    // - Yes, same action and target: the phone sent it twice (say, after a
    //   network blip). Save nothing and answer OK (ALREADY_RECORDED).
    // - Yes, a different choice: refuse. A player can't change their mind.
    const earlierConfirm = await findNightAction(
      tx,
      game.id,
      game.round,
      actorRow.id,
    );
    if (earlierConfirm) {
      const sameChoice =
        earlierConfirm.type === action.type &&
        earlierConfirm.targetId === action.targetId;
      if (!sameChoice) {
        throw new HttpException(
          HttpStatus.CONFLICT,
          "You've already made your choice tonight.",
        );
      }
      return {
        status: SubmitNightActionStatus.ALREADY_RECORDED,
        isMafia: detectiveAnswer,
      };
    }

    await insertNightAction(tx, game.id, game.round, action);
    await touchGame(tx, game.id);
    return {
      status: SubmitNightActionStatus.RECORDED,
      isMafia: detectiveAnswer,
    };
  });
}

// Ends the night when its mode's rule allows (decision record 2026-10-24
// Q2–Q5, Q9, Q11, Q15, Q17). Works out the night's outcome, saves it as the
// GameRound row and returns it, in the same transaction that moves the game
// to the day, so the day never starts without its night recap. No route:
// the confirm's controller calls it BY_CONFIRM, and the night timer will
// call it BY_TIMER. Holding the room lock means a night ends exactly once,
// even when two calls race. Nothing to do is answered with a status, not
// thrown (Q12). `now` is a parameter so a test can act as a late timer.
export async function endNight(
  gameId: string,
  mode: EndNightMode,
  now: Date = new Date(),
): Promise<EndNightResult> {
  return runInTransaction(async (tx): Promise<EndNightResult> => {
    // 1. The game exists, and its room is still open.
    const roomId = await findRoomIdOfGame(tx, gameId);
    if (!roomId) throw gameNotFoundError();
    const roomIsOpen = await lockOpenRoomById(tx, roomId);
    if (!roomIsOpen) return { status: EndNightStatus.NOT_NIGHT };

    // 2. It is night.
    const game = await findGameWithParticipants(tx, gameId);
    if (game.phase !== Phase.NIGHT) return { status: EndNightStatus.NOT_NIGHT };

    // 3. Everyone on tonight, and what they confirmed.
    const players = playersOnNight(game.participants, game.round);
    const actions = await findNightActions(tx, game.id, game.round);

    // 4. The mode's own rule says the night may end now. A timer that
    // fires early can't cut the night short (Q5).
    const everyoneConfirmed = hasEveryNightRoleActed(players, actions);
    const timeIsUp = isPastDeadline(game.phaseEndsAt, now);
    if (mode === EndNightMode.BY_CONFIRM && !everyoneConfirmed) {
      return { status: EndNightStatus.NOT_ENDED_YET };
    }
    if (mode === EndNightMode.BY_TIMER && !timeIsUp) {
      return { status: EndNightStatus.NOT_ENDED_YET };
    }

    // 5. The night's outcome. Anyone who didn't confirm counts as a skip,
    // and nothing is saved for them (Q4).
    const outcome = computeNightOutcome(players, actions);

    // 6. Save the outcome, and the death if there was one.
    const gameRound = await insertGameRound(tx, game.id, game.round, outcome);
    let killedPlayerId: string | null = null;
    if (outcome.mafiaTargetStatus === TargetStatus.KILLED) {
      killedPlayerId = outcome.mafiaTargetId;
      if (killedPlayerId !== null) {
        await markParticipantKilled(tx, killedPlayerId, game.round);
      }
    }

    // 7. The win check, after every night, even one where nobody died (Q11).
    const playersAfterNight = players.map((player) => {
      if (player.id !== killedPlayerId) return player;
      return { ...player, status: PlayerStatus.DEAD };
    });
    const winner = findWinner(playersAfterNight);

    // 8. A winner ends the game; otherwise the day begins, with its deadline.
    if (winner !== null) {
      await markGameOver(tx, game.id, winner, endReasonForWinner(winner));
      return { status: EndNightStatus.GAME_OVER, gameRound, winner };
    }
    const dayEndsAt = deadlineAfter(now, game.dayLengthInSeconds);
    await markDayStarted(tx, game.id, dayEndsAt);
    return { status: EndNightStatus.DAY_STARTED, gameRound };
  });
}

// The caller's own seat and role (2026-10-24 Q18), so the phone knows which
// role screens to show. Never anyone else's role. Also the first check of
// the other reads (Q19), so "who is playing" means the same in all of them.
// No route yet: chosen when the screens are wired (2026-10-11 Q17).
export async function getMyRole(
  gameId: string,
  guestToken: string,
): Promise<MyRole> {
  const guest = await findGuestByToken(guestToken);
  if (!guest) throw notInGameError();
  const requester = { guestUserId: guest.id, userId: guest.userId };

  return runReadOnly(async (db): Promise<MyRole> => {
    const roomId = await findRoomIdOfGame(db, gameId);
    if (!roomId) throw gameNotFoundError();

    const seat = await findParticipantByRequester(db, gameId, requester);
    if (seat === null) throw notInGameError();
    if (seat.leftAt !== null) throw notInGameError(); // left the game
    if (seat.role === null) throw notInGameError(); // never dealt in (left the lobby before Begin)
    return { participantId: seat.id, role: seat.role };
  });
}

// One finished night as the caller may see it (2026-10-24 Q17, Q18): the
// public part for every player, plus only the caller's own private part.
// Read from the night's stored round row. One call for every phone, and the
// server alone decides what each caller sees.
export async function getMyNightResult(
  gameId: string,
  guestToken: string,
  round: number,
): Promise<MyNightResult> {
  const myRole = await getMyRole(gameId, guestToken);

  return runReadOnly(async (db): Promise<MyNightResult> => {
    const gameRound = await findGameRound(db, gameId, round);
    if (!gameRound) throw nightNotOverError();

    // The doctor's part, only for the doctor.
    let doctorPart: MyNightResult["doctor"] = null;
    if (myRole.role === Role.DOCTOR) {
      doctorPart = {
        protectedPlayerId: gameRound.doctorProtectedId,
        outcome: doctorOutcomeOf(gameRound),
      };
    }

    // The detective's part, only for the detective, and only if they
    // investigated someone. The answer is the target's role, which never
    // changes during a game (Q9).
    let detectivePart: MyNightResult["detective"] = null;
    const detectiveTargetId = gameRound.detectiveTargetId;
    if (myRole.role === Role.DETECTIVE && detectiveTargetId !== null) {
      const targetRow = await findParticipant(db, gameId, detectiveTargetId);
      if (targetRow) {
        detectivePart = {
          targetId: detectiveTargetId,
          isMafia: isMafia(targetRow),
        };
      }
    }

    return {
      round: gameRound.round,
      mafiaTargetId: gameRound.mafiaTargetId,
      mafiaTargetStatus: gameRound.mafiaTargetStatus,
      doctor: doctorPart,
      detective: detectivePart,
    };
  });
}

// Every investigation the detective has made in this game, oldest night
// first, each with its answer. Read from the NightAction rows, not GameRound,
// so tonight's answer shows before the night ends, e.g. after a reconnect
// (2026-10-24 Q13, Q18). A player who isn't the detective gets the generic
// 403 (Q19).
export async function getInvestigations(
  gameId: string,
  guestToken: string,
): Promise<Investigation[]> {
  const myRole = await getMyRole(gameId, guestToken);
  if (myRole.role !== Role.DETECTIVE) throw notAllowedToSeeError();

  return runReadOnly(async (db): Promise<Investigation[]> => {
    const investigateRows = await findInvestigations(db, gameId, myRole.participantId);
    const investigations: Investigation[] = [];
    for (const row of investigateRows) {
      // An INVESTIGATE row always has a target (the skip CHECK). This check
      // is only there so TypeScript knows the target isn't null.
      if (row.targetId === null || row.target === null) continue;
      investigations.push({
        round: row.round,
        detectiveId: row.actorId,
        targetId: row.targetId,
        isMafia: isMafia(row.target),
      });
    }
    return investigations;
  });
}

// SAVED only when the doctor protected exactly the player the mafia
// attacked; every other night is NOT_SAVED (2026-10-24 Q18).
function doctorOutcomeOf(
  gameRound: Pick<GameRound, "doctorProtectedId" | "mafiaTargetId">,
): DoctorNightOutcome {
  const protectedPlayerId = gameRound.doctorProtectedId;
  if (protectedPlayerId !== null && protectedPlayerId === gameRound.mafiaTargetId) {
    return DoctorNightOutcome.SAVED;
  }
  return DoctorNightOutcome.NOT_SAVED;
}

// Why the game ended, from who won. A town win can't happen at night, but
// findWinner is shared with the vote (later), so both teams are mapped here.
function endReasonForWinner(winner: Team): GameEndReason {
  return winner === Team.MAFIA
    ? GameEndReason.MAFIA_MAJORITY
    : GameEndReason.MAFIA_ELIMINATED;
}
