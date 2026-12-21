import cors from "cors";
import express from "express";
import { createMongoClient, getSlotsCollection, getSpecialistsCollection } from "./db.js";
import createSpecialistsRouter from "./specialists.js";
import createSpecialistSlotsRouter from "./specialist-slots.js";

const app = express();
const port = Number(process.env.PORT ?? 5000);
const mongoClient = createMongoClient();

await mongoClient.connect();

app.use(cors({
  origin: [process.env.CLIENT_ORIGIN ?? "http://localhost:3000"],
}));

app.get("/api/health", (_request, response) => {
  response.json({ service: "medivance-healthcare-api", status: "ok" });
});

const specialists = getSpecialistsCollection(mongoClient);
const slots = getSlotsCollection(mongoClient);

app.use("/api/specialists", createSpecialistsRouter(specialists));
app.use("/api/specialists", createSpecialistSlotsRouter(specialists, slots));

const server = app.listen(port, () => {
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
