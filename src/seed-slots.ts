import {
  createMongoClient,
  getSlotsCollection,
  getSpecialistsCollection,
  type AppointmentSlot,
  type Specialist,
} from "./db.js";

const slotTimes = [
  { dayOffset: 1, localHour: 10 },
  { dayOffset: 1, localHour: 15 },
  { dayOffset: 2, localHour: 10 },
  { dayOffset: 2, localHour: 15 },
];

const dhakaOffsetHours = 6;
const hourMs = 60 * 60 * 1000;
const dhakaToday = new Date(Date.now() + dhakaOffsetHours * hourMs);

function demoStart(dayOffset: number, localHour: number) {
  // Store UTC instants while scheduling against the Bangladesh calendar day.
  return new Date(Date.UTC(
    dhakaToday.getUTCFullYear(),
    dhakaToday.getUTCMonth(),
    dhakaToday.getUTCDate() + dayOffset,
    localHour - dhakaOffsetHours,
  ));
}

function isSupportedMode(mode: string): mode is AppointmentSlot["mode"] {
  return mode === "Online" || mode === "In person";
}

const mongoClient = createMongoClient();

try {
  await mongoClient.connect();

  const specialists = await getSpecialistsCollection(mongoClient)
    .find({ id: /^demo-0[1-8]$/ })
    .project<Pick<Specialist, "id" | "fee" | "modes">>({ _id: 0, id: 1, fee: 1, modes: 1 })
    .toArray();

  const demoSlots = specialists.flatMap((specialist) => {
    const modes = specialist.modes.filter(isSupportedMode);
    if (!modes.length) return [];

    return slotTimes.map(({ dayOffset, localHour }, index): AppointmentSlot => {
      const startsAt = demoStart(dayOffset, localHour);

      return {
        id: `${specialist.id}-${startsAt.getTime()}`,
        specialistId: specialist.id,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 30 * 60 * 1000),
        mode: modes[index % modes.length],
        fee: specialist.fee,
        status: "available",
        isDemo: true,
      };
    });
  });

  if (!demoSlots.length) {
    throw new Error("Run npm run seed:specialists before adding demo slots.");
  }

  const slots = getSlotsCollection(mongoClient);
  await slots.createIndex({ specialistId: 1, startsAt: 1 }, { unique: true });

  const result = await slots.bulkWrite(
    demoSlots.map((slot) => ({
      updateOne: {
        filter: { specialistId: slot.specialistId, startsAt: slot.startsAt },
        update: { $setOnInsert: slot },
        upsert: true,
      },
    })),
    { ordered: false },
  );

  console.log("Demo slots inserted: " + result.upsertedCount);
  console.log("Demo slots already present: " + result.matchedCount);
} finally {
  await mongoClient.close();
}
