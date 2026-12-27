import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import cors from "cors";
import express from "express";
import createAdminAccountsRouter from "./admin-accounts.js";
import createAdminVerificationRouter from "./admin-verification.js";
import { createAdminAnalyticsRouter, createOperatorAnalyticsRouter } from "./analytics.js";
import createAppointmentsRouter from "./appointments.js";
import { createAuth } from "./auth.js";
import { createMongoClient, getSlotsCollection, getSpecialistsCollection } from "./db.js";
import createHealthAssistantRouter from "./health-assistant.js";
import createOperatorConsultationsRouter from "./operator-consultations.js";
import createOperatorLicenseRouter from "./license-documents.js";
import createOperatorProfileRouter from "./operator-profile.js";
import createOperatorSlotsRouter from "./operator-slots.js";
import createPatientConsultationsRouter from "./patient-consultations.js";
import createPatientPaymentsRouter from "./patient-payments.js";
import createPaymentsRouter from "./payments.js";
import createProfileRouter from "./profile.js";
import createSpecialistsRouter from "./specialists.js";
import createSpecialistSlotsRouter from "./specialist-slots.js";
import { createAdminSupportRouter, createSupportRouter } from "./support.js";
import createTrustMetricsRouter from "./trust-metrics.js";

const app = express();
const port = Number(process.env.PORT ?? 5000);
const clientOrigin = new URL(process.env.CLIENT_ORIGIN ?? "http://localhost:3000").origin;
const configuredCallback = process.env.PAYMENT_CALLBACK_ORIGIN?.trim();
const callbackOrigin = new URL(configuredCallback || `http://localhost:${port}`).origin;
const mongoClient = createMongoClient();

await mongoClient.connect();

const auth = createAuth(mongoClient, clientOrigin);

app.use(cors({
  origin: [clientOrigin],
  credentials: true,
}));

app.all("/api/auth/*splat", toNodeHandler(auth));

app.use("/api/profile", createProfileRouter(mongoClient, auth));
app.use("/api/support", createSupportRouter(mongoClient));
app.use("/api/admin/support", createAdminSupportRouter(mongoClient, auth));

app.use("/api/appointments", express.json({ limit: "16kb" }), createAppointmentsRouter(mongoClient, auth));

app.use(
  "/api/payments",
  express.json({ limit: "16kb" }),
  express.urlencoded({ extended: false, limit: "16kb", parameterLimit: 80 }),
  createPaymentsRouter(mongoClient, auth, clientOrigin, callbackOrigin),
);

app.use("/api/patient/consultations", express.json({ limit: "64kb" }), createPatientConsultationsRouter(mongoClient, auth));
app.use("/api/patient", createPatientPaymentsRouter(mongoClient, auth));

app.use("/api/operator/queue", express.json({ limit: "64kb" }), createOperatorConsultationsRouter(mongoClient, auth));
app.use("/api/operator/slots", express.json({ limit: "16kb" }), createOperatorSlotsRouter(mongoClient, auth));

app.use("/api/operator/license", createOperatorLicenseRouter(mongoClient, auth));
app.use("/api/operator", express.json({ limit: "16kb" }), createOperatorProfileRouter(mongoClient, auth));

app.use("/api/analytics", createOperatorAnalyticsRouter(mongoClient, auth));
app.use("/api/admin/accounts", express.json({ limit: "16kb" }), createAdminAccountsRouter(mongoClient, auth));
app.use("/api/admin", createAdminAnalyticsRouter(mongoClient, auth));
app.use("/api/admin", express.json({ limit: "16kb" }), createAdminVerificationRouter(mongoClient, auth));

app.get("/api/account", async (request, response) => {
  response.set("Cache-Control", "private, no-store");

  try {
    const current = await auth.api.getSession({
      headers: fromNodeHeaders(request.headers),
      query: { disableRefresh: true },
    });

    if (!current) {
      return response.status(401).json({ message: "Please log in." });
    }

    const access = await auth.readAccountAccess(current.user.id);
    if (!access || access.suspended || (current.session.accessVersion ?? 0) !== access.version) {
      return response.status(401).json({ message: "Please log in." });
    }

    const { name, email, image } = current.user;
    return response.json({ user: { name, email, role: access.role, image: image ?? null } });
  } catch (error) {
    console.error("Account session lookup failed:", error);
    return response.status(503).json({ message: "Account is temporarily unavailable." });
  }
});

app.get("/api/health", (_request, response) => {
  response.json({ service: "medivance-healthcare-api", status: "ok" });
});

const specialists = getSpecialistsCollection(mongoClient);
const slots = getSlotsCollection(mongoClient);

app.use("/api/health-assistant", createHealthAssistantRouter(specialists, auth));
app.use("/api/trust-metrics", createTrustMetricsRouter(mongoClient));

app.use("/api/specialists", createSpecialistsRouter(specialists));
app.use("/api/specialists", createSpecialistSlotsRouter(specialists, slots));

const server = app.listen(port, "0.0.0.0", () => {
  console.log("Connected to MongoDB.");
  console.log("MediVance Healthcare API is running on port " + port);
});

function shutdown() {
  server.close(() => {
    void mongoClient.close().catch(() => console.error("Failed to close the MongoDB connection."));
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);