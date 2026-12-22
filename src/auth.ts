import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import type { MongoClient } from "mongodb";
import { getDatabase } from "./db.js";

export function createAuth(mongoClient: MongoClient, clientOrigin: string) {
  const secret = process.env.BETTER_AUTH_SECRET?.trim();

  if (!secret || secret.length < 32) {
    throw new Error("Set BETTER_AUTH_SECRET in the server .env file.");
  }

  return betterAuth({
    appName: "MediVance Healthcare",
    baseURL: clientOrigin,
    secret,
    database: mongodbAdapter(getDatabase(mongoClient), { client: mongoClient }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 6,
    },
    user: {
      additionalFields: {
        accountType: {
          type: ["patient", "operator"],
          required: false,
          returned: false,
          defaultValue: "patient",
        },
        role: {
          type: "string",
          defaultValue: "user",
          input: false,
        },
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => ({
            data: { ...user, role: user.accountType === "operator" ? "operator" : "user" },
          }),
        },
      },
    },
    plugins: [
      jwt({
        disableSettingJwtHeader: true,
        jwt: {
          issuer: clientOrigin,
          audience: "medivance-appointments",
          expirationTime: "5m",
          definePayload: ({ user }) => ({ role: user.role }),
        },
      }),
    ],
    hooks: {
      before: createAuthMiddleware(async (context) => {
        if (context.path !== "/sign-up/email") return;

        const image = context.body?.image;
        if (image) {
          const url = typeof image === "string" && image.length <= 512 ? URL.parse(image) : null;
          if (url?.protocol !== "https:" || url.username || url.password) {
            throw new APIError("BAD_REQUEST", { message: "Enter a valid HTTPS profile image URL." });
          }
        }

        const password = context.body?.password;
        if (typeof password !== "string" || !/\p{Lu}/u.test(password) || !/\p{Ll}/u.test(password)) {
          throw new APIError("BAD_REQUEST", {
            message: "Use a password with an uppercase and a lowercase letter.",
          });
        }
      }),
    },
  });
}
