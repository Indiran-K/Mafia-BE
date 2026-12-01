import type { NextFunction, Request, Response } from "express";
import { requireGuestToken } from "../../common/auth";
import { HttpStatus } from "../../common/enums/http-status.enum";
import { EndNightMode, SubmitNightActionStatus } from "./games.enum";
import type { GameIdParamsDto, NightActionDto } from "./games.request.dto";
import {
  GameSummaryResponseDto,
  NightActionResponseDto,
} from "./games.response.dto";
import { endNight, startGame, submitNightAction } from "./games.service";

// "Begin the game". The params were checked by GameIdParamsDto and every
// failure is thrown by the service, so only the success reply is here. The
// reply is the bare game, no participants, so no roles (Q18 decision 2).
// The `as unknown as` cast: validate() already replaced req.params with a
// GameIdParamsDto, but Express types params as a string dictionary, and a
// typed Request<GameIdParamsDto> doesn't fit the router's handler types.
export async function start(req: Request, res: Response, next: NextFunction) {
  try {
    const guestToken = requireGuestToken(req); //! needs to be re-written once implemented with JWT
    const { gameId } = req.params as unknown as GameIdParamsDto;
    const game = await startGame({ gameId, guestToken });
    res.status(HttpStatus.OK).json(new GameSummaryResponseDto(game));
  } catch (error) {
    next(error);
  }
}

// A night confirm. The shape was checked by NightActionDto; every game rule
// is in the service. A retry of the same confirm gets the same body as the
// first, with 200 instead of 201.
//
// After saving, it asks endNight whether this was the last confirm the night
// was waiting for (2026-10-24 Q2). That runs for a retry too: if endNight
// failed after an earlier save, the confirm stays saved and the error
// middleware sends 500; the phone's retry then gets 200 and runs endNight
// again, so a quick night still ends before the timer.
export async function nightAction(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const guestToken = requireGuestToken(req); //! needs to be re-written once implemented with JWT
    const { gameId } = req.params as unknown as GameIdParamsDto; // same cast as start
    const { round, type, targetId } = req.body as NightActionDto;
    const result = await submitNightAction({
      gameId,
      guestToken,
      round,
      type,
      targetId,
    });
    await endNight(gameId, EndNightMode.BY_CONFIRM);

    const httpStatus =
      result.status === SubmitNightActionStatus.RECORDED
        ? HttpStatus.CREATED
        : HttpStatus.OK;
    res.status(httpStatus).json(new NightActionResponseDto(result.isMafia));
  } catch (error) {
    next(error);
  }
}
