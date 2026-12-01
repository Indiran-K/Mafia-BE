import { ConnectionStatus, PlayerStatus, Role, Team } from "../enums/enums";
import type { Player } from "../interfaces/types";

/**
 * Below this many active players, an in-progress game aborts due to
 * attrition. Deliberately lower than the 5-to-start lobby minimum — a game
 * already underway only needs to keep going, not restart from scratch.
 */
export const MIN_ALIVE_PLAYERS = 4;

export function shouldAbortForAttrition(players: Player[]): boolean {
  const activePlayers = players.filter(
    (player) =>
      player.status === PlayerStatus.ALIVE &&
      player.connection !== ConnectionStatus.OFFLINE,
  );
  return activePlayers.length < MIN_ALIVE_PLAYERS;
}

// A game nobody has touched for this long is ended as ABANDONED the next
// time anyone touches its room (decision record 2026-10-03, Q16).
const GAME_IDLE_TIMEOUT_MS = 30 * 60 * 1000;

// True once a game has gone the full idle timeout with no activity, so a
// game whose players all vanished can't block its room forever. `now` is a
// parameter so tests can check the 29- and 31-minute edges without waiting.
export function isGameIdle(
  game: { lastActivityAt: Date },
  now: Date = new Date(),
): boolean {
  const idleForMs = now.getTime() - game.lastActivityAt.getTime();
  return idleForMs >= GAME_IDLE_TIMEOUT_MS;
}

// The one place a phase length turns into a deadline (decision record
// 2026-10-24, Q6): the night now, the day in Task 6. Pure so a test can pass
// a fixed start time and check the exact result.
export function deadlineAfter(start: Date, lengthInSeconds: number): Date {
  return new Date(start.getTime() + lengthInSeconds * 1000);
}

// True once a phase's time has run out, so a late action is refused. The
// deadline moment itself already counts as late (2026-10-24 Q5). A phase
// with no deadline (null) never runs out. `now` is a parameter so tests can
// check the exact edge, the same as isGameIdle.
export function isPastDeadline(
  phaseEndsAt: Date | null,
  now: Date = new Date(),
): boolean {
  if (phaseEndsAt === null) return false;
  return now.getTime() >= phaseEndsAt.getTime();
}

// The win conditions from CLAUDE.md, in one place so the night end and
// (later) the vote end can't disagree. Town wins when no mafia are left
// alive. Mafia win when the living mafia are at least as many as everyone
// else alive (detective, doctor and town are all on the town team). null
// while the game goes on. The dead aren't counted.
export function findWinner(
  players: { role: Role; status: PlayerStatus }[],
): Team | null {
  let livingPlayerCount = 0;
  let livingMafiaCount = 0;
  for (const player of players) {
    if (player.status !== PlayerStatus.ALIVE) continue;
    livingPlayerCount++;
    if (player.role === Role.MAFIA) livingMafiaCount++;
  }
  const livingTownTeamCount = livingPlayerCount - livingMafiaCount;

  if (livingMafiaCount === 0) return Team.TOWN;
  if (livingMafiaCount >= livingTownTeamCount) return Team.MAFIA;
  return null;
}
