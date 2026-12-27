import { ObjectId, type ClientSession, type MongoClient } from "mongodb";
import { getDatabase } from "./db.js";

export type AccountRole = "user" | "operator" | "admin";

type Account = {
  _id: ObjectId | string;
  name: string;
  email: string;
  image?: string | null;
  phone?: string;
  bio?: string;
  role?: AccountRole;
  suspended?: boolean;
  accessVersion?: number;
  adminRevision?: number;
  listingRevision?: number;
  updatedAt: Date;
};

export function isAccountRole(value: unknown): value is AccountRole {
  return value === "user" || value === "operator" || value === "admin";
}

export function accountIds(id: string) {
  return ObjectId.isValid(id) ? [id, new ObjectId(id)] : [id];
}

export function getAccountsCollection(client: MongoClient) {
  return getDatabase(client).collection<Account>("user");
}

export async function readAccountAccess(client: MongoClient, id: string, session?: ClientSession) {
  const account = await getAccountsCollection(client).findOne(
    { _id: { $in: accountIds(id) } },
    { session, projection: { role: 1, suspended: 1, accessVersion: 1 } },
  );
  if (!account) return null;

  return {
    role: account.role ?? "user",
    suspended: account.suspended === true,
    version: account.accessVersion ?? 0,
  };
}

export async function operatorCanTakeBookings(client: MongoClient, specialistId: string, session?: ClientSession) {
  const prefix = "operator-";
  if (!specialistId.startsWith(prefix)) return true;

  const access = await readAccountAccess(client, specialistId.slice(prefix.length), session);
  return access?.role === "operator" && !access.suspended;
}
