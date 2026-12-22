import { MongoClient } from "mongodb";

export type Specialist = {
  id: string;
  name: string;
  department: string;
  city: string;
  fee: number;
  modes: string[];
  verified?: boolean;
  rating?: number;
};

export type AppointmentSlot = {
  id: string;
  specialistId: string;
  startsAt: Date;
  endsAt: Date;
  mode: "Online" | "In person";
  fee: number;
  status: "available" | "booked" | "cancelled";
  isDemo?: boolean;
};

export function createMongoClient() {
  const uri = process.env.MONGODB_URI?.trim();

  if (!uri) {
    throw new Error("Add MONGODB_URI to the server .env file.");
  }

  return new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
}

export function getDatabase(client: MongoClient) {
  const databaseName = process.env.MONGODB_DB?.trim() || "medivance_healthcare";
  return client.db(databaseName);
}

export function getSpecialistsCollection(client: MongoClient) {
  return getDatabase(client).collection<Specialist>("specialists");
}

export function getSlotsCollection(client: MongoClient) {
  return getDatabase(client).collection<AppointmentSlot>("slots");
}
