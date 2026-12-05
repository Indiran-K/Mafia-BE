import type { Prisma } from "../generated/prisma/client";
import { prisma } from "./client";

// Runs `work` as one all-or-nothing database transaction. Services call this
// so they can own the "lock → check → write" flow without importing the
// Prisma client themselves (decision record 2026-10-09, Q10). Repository
// functions take the `tx` it hands over, so every read and write inside
// shares the transaction — and any room lock taken in it.
export function runInTransaction<Result>(
  work: (tx: Prisma.TransactionClient) => Promise<Result>,
): Promise<Result> {
  return prisma.$transaction(work);
}

// Runs read-only work with the plain database client, no transaction
// (decision record 2026-10-24 Q19). For reads that take no lock and write
// nothing: a transaction would only add a BEGIN/COMMIT round trip, and under
// Postgres's default READ COMMITTED it wouldn't give one snapshot anyway.
// Hands over the same client type as runInTransaction, so repository
// functions work unchanged and services still don't import Prisma (Q10).
export function runReadOnly<Result>(
  work: (db: Prisma.TransactionClient) => Promise<Result>,
): Promise<Result> {
  return work(prisma);
}
