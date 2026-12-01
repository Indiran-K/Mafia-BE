import type { NightActionType, Team } from "../../game/enums/enums";
import type {
  Game,
  GameParticipant,
  GameRound,
} from "../../generated/prisma/client";
import type { EndNightStatus, SubmitNightActionStatus } from "./games.enum";

// Who a participant (or a room's creator) is, already resolved by the
// service. Maps one-to-one onto the two owner columns, so repositories
// never need to know about guest tokens or logins. A guest fills
// guestUserId (plus userId if that guest has signed up); a logged-in
// player fills only userId.
export interface ParticipantOwner {
  guestUserId: string | null;
  userId: string | null;
}

export interface StartGameInput {
  gameId: string;
  guestToken: string;
}

// The game plus everyone who has ever joined it. What the night flows load
// once the room lock is held.
export type GameWithParticipants = Game & { participants: GameParticipant[] };

export interface SubmitNightActionInput {
  gameId: string;
  guestToken: string;
  // Which night the phone is acting in (Q2 check 3).
  round: number;
  type: NightActionType;
  // null only for a skip.
  targetId: string | null;
}

// isMafia is the detective's answer (Q15), null for every other action.
// Whether the night ended isn't here: the controller asks endNight
// (2026-10-24 Q2).
export interface SubmitNightActionResult {
  status: SubmitNightActionStatus;
  isMafia: boolean | null;
}

// What endNight answers. Only an ended night carries its GameRound, and only
// a finished game carries the winner. Not sent to the phone: it's for the
// server's own announcement once Socket.io exists.
export type EndNightResult =
  | { status: EndNightStatus.NOT_ENDED_YET }
  | { status: EndNightStatus.NOT_NIGHT }
  | { status: EndNightStatus.DAY_STARTED; gameRound: GameRound }
  | { status: EndNightStatus.GAME_OVER; gameRound: GameRound; winner: Team };
