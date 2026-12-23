import { createRequire } from "node:module";
import PDFDocument from "pdfkit";
import type { Appointment, Payment } from "./db.js";

const require = createRequire(import.meta.url);
const font = require.resolve(
  "@expo-google-fonts/noto-sans-bengali/400Regular/NotoSansBengali_400Regular.ttf",
);

const primary = "#343ca5";
const ink = "#1b2340";
const muted = "#4f5d7e";
const dateFormat = new Intl.DateTimeFormat("en-BD", {
  timeZone: "Asia/Dhaka",
  dateStyle: "medium",
  timeStyle: "short",
});
const amountFormat = new Intl.NumberFormat("en-BD", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function createPaymentReceipt(payment: Payment, appointment: Appointment, paidAt: Date) {
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 52,
      font,
      info: {
        Title: "MediVance Healthcare Sandbox Payment Receipt",
        Author: "MediVance Healthcare",
      },
    });

    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.once("error", reject);
    doc.once("end", () => resolve(Buffer.concat(chunks)));

    doc.fillColor(primary).fontSize(14).text("MediVance Healthcare");
    doc.moveDown(0.45).fillColor(ink).fontSize(25).text("Payment receipt");
    doc.moveDown(0.25).fillColor(muted).fontSize(10).text("SSLCommerz sandbox · All times are in Bangladesh time.");
    doc.moveDown(1.2);

    const details = [
      ["Specialist", appointment.specialistName],
      ["Consultation", `${dateFormat.format(appointment.startsAt)} · ${appointment.mode}`],
      ["Appointment reference", appointment.id],
      ["SSLCommerz transaction ID", payment._id],
      ["Payment date", dateFormat.format(paidAt)],
      ["Payment status", "Paid"],
    ];
    for (const [label, value] of details) {
      doc.fillColor(muted).fontSize(9).text(label);
      doc.fillColor(ink).fontSize(12).text(value);
      doc.moveDown(0.65);
    }

    doc.moveDown(0.25);
    doc.fillColor(muted).fontSize(10).text("Total paid");
    doc.fillColor(primary).fontSize(21).text(`${payment.currency} ${amountFormat.format(payment.amount)}`);
    doc.end();
  });
}
