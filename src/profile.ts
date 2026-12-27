import express, { Router, type ErrorRequestHandler, type Response } from "express";
import type { MongoClient } from "mongodb";
import { accountIds, getAccountsCollection } from "./account-access.js";
import type { createAuth } from "./auth.js";
import { requireRole } from "./require-role.js";

const imageTypes = ["image/jpeg", "image/png", "image/webp"];
const imageLimit = 2 * 1024 * 1024;
const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const jpegHeader = Buffer.from([0xff, 0xd8, 0xff]);
const projection = { _id: 0, name: 1, email: 1, phone: 1, bio: 1, image: 1 } as const;

type ProfileFields = {
  name: string;
  email: string;
  phone?: string;
  bio?: string;
  image?: string | null;
};

function toProfile(account: ProfileFields) {
  return {
    name: account.name,
    email: account.email,
    phone: account.phone ?? "",
    bio: account.bio ?? "",
    image: account.image ?? null,
  };
}

function accountFilter(response: Response) {
  const userId: string = response.locals.userId;
  const version: number = response.locals.accessVersion;
  return {
    _id: { $in: accountIds(userId) },
    suspended: { $ne: true },
    ...(version === 0
      ? { $or: [{ accessVersion: 0 }, { accessVersion: { $exists: false } }] }
      : { accessVersion: version }),
  };
}

function missingAccount(response: Response) {
  return response.status(401).json({ message: "Your account access changed. Sign in again." });
}

function matchesImageType(file: Buffer, type: string | false | null) {
  if (type === "image/png") return file.subarray(0, pngHeader.length).equals(pngHeader);
  if (type === "image/jpeg") return file.subarray(0, jpegHeader.length).equals(jpegHeader);
  return type === "image/webp" && file.length >= 12
    && file.toString("ascii", 0, 4) === "RIFF" && file.toString("ascii", 8, 12) === "WEBP";
}

async function uploadToImgBB(key: string, file: Buffer) {
  const endpoint = new URL("https://api.imgbb.com/1/upload");
  endpoint.searchParams.set("key", key);
  const body = new FormData();
  body.set("image", file.toString("base64"));

  const result = await fetch(endpoint, {
    method: "POST",
    body,
    signal: AbortSignal.timeout(18_000),
    redirect: "error",
  });
  if (!result.ok) throw new Error("ImgBB rejected the upload.");

  const payload = await result.json() as { success?: boolean; data?: { url?: string } } | null;
  const image = typeof payload?.data?.url === "string" ? URL.parse(payload.data.url) : null;
  if (!payload?.success || image?.origin !== "https://i.ibb.co" || image.username || image.password) {
    throw new Error("ImgBB did not return an image URL.");
  }
  return image.href;
}

export default function createProfileRouter(client: MongoClient, auth: ReturnType<typeof createAuth>) {
  const router = Router();
  const accounts = getAccountsCollection(client);
  const activeUploads = new Set<string>();

  router.use(requireRole(auth));

  router.get("/", async (_request, response) => {
    const account = await accounts.findOne(accountFilter(response), { projection });
    if (!account) return missingAccount(response);
    return response.json({ profile: toProfile(account) });
  });

  router.patch("/", express.json({ limit: "8kb" }), async (request, response) => {
    const body = request.body as { name?: unknown; phone?: unknown; bio?: unknown } | undefined;
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    const phone = typeof body?.phone === "string" ? body.phone.trim() : null;
    const bio = typeof body?.bio === "string" ? body.bio.trim() : null;

    if (name.length < 2 || name.length > 100) {
      return response.status(400).json({ message: "Enter a name between 2 and 100 characters." });
    }
    if (phone === null || phone.length > 30
      || (phone && (!/^\+?[0-9][0-9 ().-]*$/.test(phone) || !/^\d{7,15}$/.test(phone.replace(/\D/g, ""))))) {
      return response.status(400).json({ message: "Enter a phone number with 7 to 15 digits, or leave it blank." });
    }
    if (bio === null || bio.length > 500) {
      return response.status(400).json({ message: "Keep your bio to 500 characters or fewer." });
    }

    const account = await accounts.findOneAndUpdate(
      accountFilter(response),
      { $set: { name, phone, bio, updatedAt: new Date() } },
      { returnDocument: "after", projection },
    );
    if (!account) return missingAccount(response);
    return response.json({ profile: toProfile(account) });
  });

  router.put("/avatar", express.raw({ type: imageTypes, limit: imageLimit }), async (request, response) => {
    const image: unknown = request.body;
    if (!Buffer.isBuffer(image) || !matchesImageType(image, request.is(imageTypes))) {
      return response.status(400).json({ message: "Choose a JPG, PNG, or WebP photo up to 2 MB." });
    }

    const key = process.env.IMGBB_API_KEY?.trim();
    if (!key) {
      return response.status(503).json({ message: "Photo upload is unavailable. Configure IMGBB_API_KEY on the server." });
    }

    const userId: string = response.locals.userId;
    if (activeUploads.has(userId)) {
      return response.status(409).json({ message: "An upload is already in progress for this account." });
    }

    activeUploads.add(userId);
    try {
      const imageUrl = await uploadToImgBB(key, image).catch(() => null);
      if (!imageUrl) {
        return response.status(502).json({ message: "ImgBB could not upload the photo. Check the server key and try again." });
      }
      const account = await accounts.findOneAndUpdate(
        accountFilter(response),
        { $set: { image: imageUrl, updatedAt: new Date() } },
        { returnDocument: "after", projection },
      );
      if (!account) return missingAccount(response);
      return response.json({ profile: toProfile(account) });
    } finally {
      activeUploads.delete(userId);
    }
  });

  const handleError: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) return next(error);
    if (error?.type === "entity.parse.failed") {
      return response.status(400).json({ message: "Could not read the profile details." });
    }
    if (error?.type === "entity.too.large") {
      return response.status(413).json({ message: "Choose a photo no larger than 2 MB." });
    }
    return response.status(503).json({ message: "Your profile is temporarily unavailable. Try again shortly." });
  };

  router.use(handleError);
  return router;
}
