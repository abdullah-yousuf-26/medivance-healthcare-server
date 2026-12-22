import { createMongoClient, getDatabase } from "./db.js";

const email = process.argv[2]?.trim().toLowerCase();
if (!email) {
  throw new Error("Pass the email of your dedicated Patient account.");
}

const client = createMongoClient();

try {
  await client.connect();
  const users = getDatabase(client).collection<{ email: string; role: string; updatedAt: Date }>("user");
  const result = await users.updateOne(
    { email, role: "user" },
    { $set: { role: "admin", updatedAt: new Date() } },
  );

  if (result.matchedCount === 1) {
    console.log("Admin access granted. Log in with that account.");
  } else if (await users.findOne({ email, role: "admin" }, { projection: { _id: 1 } })) {
    console.log("That account already has Admin access.");
  } else {
    console.error("Use a dedicated account registered as a Patient in this database.");
    process.exitCode = 1;
  }
} finally {
  await client.close();
}