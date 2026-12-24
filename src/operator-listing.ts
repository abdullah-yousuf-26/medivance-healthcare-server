import type { ClientSession, MongoClient } from "mongodb";
import { getOperatorProfilesCollection, getOperatorSpecialistId, getSpecialistsCollection } from "./db.js";

export async function updateOperatorListing(
  client: MongoClient,
  operatorId: string,
  accountAllowsListing: boolean,
  session: ClientSession,
) {
  const id = getOperatorSpecialistId(operatorId);
  const specialists = getSpecialistsCollection(client);
  const profile = accountAllowsListing
    ? await getOperatorProfilesCollection(client).findOne(
      { _id: operatorId, verificationStatus: "Approved" },
      { session },
    )
    : null;

  if (!profile) {
    await specialists.deleteOne({ id }, { session });
    return;
  }

  const { name, department, city, fee, modes } = profile;
  await specialists.updateOne(
    { id },
    { $set: { name, department, city, fee, modes, verified: true } },
    { session, upsert: true },
  );
}
