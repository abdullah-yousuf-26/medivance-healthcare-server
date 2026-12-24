import { MongoClient, ObjectId } from "mongodb";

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
  status: "available" | "reserved" | "booked" | "cancelled";
  specialistName?: string;
  clinic?: string;
  reservationId?: string;
  isDemo?: boolean;
};

export type Appointment = {
  id: string;
  patientId: string;
  slotId: string;
  specialistId: string;
  specialistName: string;
  department?: string;
  rating?: number;
  startsAt: Date;
  endsAt: Date;
  mode: AppointmentSlot["mode"];
  fee: number;
  status: "Pending" | "Confirmed" | "In progress" | "Completed" | "Cancelled";
  attendance?: "Present" | "Absent";
  symptoms?: string;
  consultationNotes?: string;
  prescription?: string;
  startedAt?: Date;
  completedAt?: Date;
  documentsSharedAt?: Date;
  createdAt: Date;
  cancelledAt?: Date;
  confirmedAt?: Date;
  paymentId?: string;
  paymentStatus?: "In progress" | "Paid" | "Review";
};

export type Payment = {
  _id: string;
  appointmentId: string;
  patientId: string;
  amount: number;
  currency: "BDT";
  status: "Unpaid" | "Paid";
  outcome?: "Failed" | "Cancelled" | "Expired" | "Review";
  sessionKey?: string;
  checkoutUrl?: string;
  validationId?: string;
  bankTransactionId?: string;
  createdAt: Date;
  updatedAt: Date;
  paidAt?: Date;
};

export type OperatorProfile = {
  _id: string;
  name: string;
  department: string;
  city: string;
  clinic: string;
  licenseNumber: string;
  fee: number;
  modes: AppointmentSlot["mode"][];
  verificationStatus: "Pending" | "Approved" | "Rejected";
  revision?: number;
  scheduleRevision?: number;
  reviewedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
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

export function getAppointmentsCollection(client: MongoClient) {
  return getDatabase(client).collection<Appointment>("appointments");
}

export function getPaymentsCollection(client: MongoClient) {
  return getDatabase(client).collection<Payment>("payments");
}

export function getOperatorProfilesCollection(client: MongoClient) {
  return getDatabase(client).collection<OperatorProfile>("operatorProfiles");
}

export function getOperatorSpecialistId(operatorId: string) {
  return `operator-${operatorId}`;
}

export async function getPatientNames(client: MongoClient, patientIds: string[]) {
  const ids = [...new Set(patientIds)].flatMap((id) => ObjectId.isValid(id) ? [id, new ObjectId(id)] : [id]);
  if (ids.length === 0) return new Map<string, string>();

  const users = await getDatabase(client).collection<{ _id: ObjectId | string; name: string }>("user")
    .find({ _id: { $in: ids } }, { projection: { name: 1 } })
    .toArray();
  return new Map(users.map((user) => [String(user._id), user.name]));
}
