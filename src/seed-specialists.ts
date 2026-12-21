import { createMongoClient, getSpecialistsCollection, type Specialist } from "./db.js";

const sampleSpecialists = [
  { id: "demo-01", name: "Dr. Farhana Karim", department: "Cardiology", city: "Dhaka", fee: 1800, modes: ["Online", "In person"], verified: true, rating: 4.9 },
  { id: "demo-02", name: "Dr. Imran Hossain", department: "Neurology", city: "Dhaka", fee: 2000, modes: ["In person"], verified: true, rating: 4.7 },
  { id: "demo-03", name: "Dr. Nusrat Jahan", department: "Pediatrics", city: "Chattogram", fee: 1200, modes: ["Online", "In person"], verified: true, rating: 4.8 },
  { id: "demo-04", name: "Dr. Tahmid Rahman", department: "Dermatology", city: "Sylhet", fee: 1500, modes: ["Online"], verified: false, rating: 4.6 },
  { id: "demo-05", name: "Dr. Sadia Islam", department: "Orthopedics", city: "Dhaka", fee: 1700, modes: ["In person"], verified: true, rating: 4.7 },
  { id: "demo-06", name: "Dr. Mahin Ahmed", department: "General Medicine", city: "Sylhet", fee: 900, modes: ["Online", "In person"], verified: true, rating: 4.5 },
  { id: "demo-07", name: "Dr. Nabila Sultana", department: "Cardiology", city: "Chattogram", fee: 1500, modes: ["Online", "In person"], verified: true, rating: 4.9 },
  { id: "demo-08", name: "Dr. Rafi Hasan", department: "Pediatrics", city: "Dhaka", fee: 1300, modes: ["Online", "In person"], verified: false, rating: 4.7 },
] satisfies Specialist[];

const mongoClient = createMongoClient();

try {
  await mongoClient.connect();
  const specialists = getSpecialistsCollection(mongoClient);

  await specialists.createIndex({ id: 1 }, { unique: true });

  const result = await specialists.bulkWrite(
    sampleSpecialists.map((profile) => ({
      updateOne: {
        filter: { id: profile.id },
        update: { $setOnInsert: profile },
        upsert: true,
      },
    })),
    { ordered: false },
  );

  const updatedProfiles = await specialists.bulkWrite(
    sampleSpecialists.map(({ id, verified, rating }) => ({
      updateOne: {
        filter: { id },
        update: [
          {
            $set: {
              verified: { $ifNull: ["$verified", verified] },
              rating: { $ifNull: ["$rating", rating] },
            },
          },
        ],
      },
    })),
    { ordered: false },
  );

  console.log("Sample specialists inserted: " + result.upsertedCount);
  console.log("Sample specialists already present: " + result.matchedCount);
  console.log("Existing profiles updated: " + updatedProfiles.modifiedCount);
} finally {
  await mongoClient.close();
}