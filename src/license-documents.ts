import express, { Router, type ErrorRequestHandler } from "express";
import { Binary, type MongoClient } from "mongodb";
import type { createAuth } from "./auth.js";
import { getDatabase, getOperatorProfilesCollection } from "./db.js";
import { updateOperatorListing } from "./operator-listing.js";
import { requireRole } from "./require-role.js";

const maxPdfSize = 2 * 1024 * 1024;
const signature = Buffer.from("%PDF-");

type LicenseDocument = {
  _id: string;
  licenseNumber: string;
  pdf: Binary;
  size: number;
  uploadedAt: Date;
};

export function getLicenseDocumentsCollection(client: MongoClient) {
  return getDatabase(client).collection<LicenseDocument>("operatorLicenseDocuments");
}

export default function createOperatorLicenseRouter(
  client: MongoClient,
  auth: ReturnType<typeof createAuth>,
) {
  const router = Router();
  const profiles = getOperatorProfilesCollection(client);
  const documents = getLicenseDocumentsCollection(client);

  router.use(requireRole(auth, "operator"));

  router.get("/", async (_request, response) => {
    const operatorId: string = response.locals.userId;
    const [profile, document] = await Promise.all([
      profiles.findOne({ _id: operatorId }, { projection: { licenseNumber: 1 } }),
      documents.findOne({ _id: operatorId }, { projection: { licenseNumber: 1, size: 1, uploadedAt: 1 } }),
    ]);

    response.json({
      document: document && profile?.licenseNumber === document.licenseNumber
        ? { size: document.size, uploadedAt: document.uploadedAt } : null,
    });
  });

  router.put("/", express.raw({ type: "application/pdf", limit: maxPdfSize }), async (request, response) => {
    const operatorId: string = response.locals.userId;
    const body: unknown = request.body;
    if (!Buffer.isBuffer(body) || !body.subarray(0, signature.length).equals(signature)) {
      response.status(400).json({ message: "Choose a PDF license document up to 2 MB." });
      return;
    }

    const uploadedAt = new Date();
    const document = await client.withSession((session) =>
      session.withTransaction(async () => {
        const profile = await profiles.findOneAndUpdate({ _id: operatorId }, {
          $set: { verificationStatus: "Pending", updatedAt: uploadedAt },
          $inc: { revision: 1 },
          $unset: { reviewedAt: "" },
        }, { session, returnDocument: "after", projection: { licenseNumber: 1 } });
        if (!profile) return null;

        const size = body.length;
        await documents.updateOne({ _id: operatorId }, {
          $set: { licenseNumber: profile.licenseNumber, pdf: new Binary(body), size, uploadedAt },
        }, { session, upsert: true });
        await updateOperatorListing(client, operatorId, false, session);
        return { size, uploadedAt };
      }),
    );

    if (!document) {
      response.status(409).json({ message: "Save your specialist profile before uploading the license." });
      return;
    }
    response.json({ document, verificationStatus: "Pending" });
  });

  const handleError: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) return next(error);
    if (error?.type === "entity.too.large") {
      return response.status(413).json({ message: "Choose a PDF no larger than 2 MB." });
    }
    return response.status(503).json({ message: "License documents are temporarily unavailable." });
  };
  router.use(handleError);
  return router;
}
