// Builds a PDF invoice for an order and returns it as a Buffer.

const PDFDocument = require("pdfkit");

const money = (n) => "Rs. " + Number(n).toLocaleString("en-LK", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// The built-in PDF font only has Latin letters, so anything else is dropped.
const latin = (s) => String(s ?? "").replace(/[^\x20-\x7E]/g, "").replace(/\s+/g, " ").trim();

function buildInvoice(order, shop) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 50 });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const dark = "#1f2937", grey = "#6b7280", accent = "#0f766e";
    const left = 50, right = 545;

    // Header
    doc.fillColor(accent).font("Helvetica-Bold").fontSize(22).text(latin(shop.name), left, 50);
    doc.fillColor(grey).font("Helvetica").fontSize(9)
      .text(latin(shop.address)).text(latin(shop.phone));
    doc.fillColor(dark).font("Helvetica-Bold").fontSize(18).text("INVOICE", 350, 50, { width: right - 350, align: "right" });
    doc.font("Helvetica").fontSize(10).fillColor(grey)
      .text(`Invoice no: ${order.id}`, 350, 76, { width: right - 350, align: "right" })
      .text(`Date: ${new Date(order.created_at).toLocaleDateString("en-GB", { timeZone: "Asia/Colombo" })}`, { width: right - 350, align: "right" })
      .text(`Payment: ${order.payment_method === "cod" ? "Cash on delivery" : "Bank transfer"}`, { width: right - 350, align: "right" });

    // Bill to
    const c = order.customer || {};
    doc.moveTo(left, 130).lineTo(right, 130).strokeColor("#e5e7eb").stroke();
    doc.fillColor(grey).fontSize(9).text("BILL TO", left, 142);
    doc.fillColor(dark).fontSize(11).font("Helvetica-Bold").text(latin(c.name) || "Customer", left, 155);
    doc.font("Helvetica").fontSize(10)
      .text(latin(c.address))
      .text(latin(c.city))
      .text(latin(c.phone || "+" + order.wa_id));

    // Items table
    let y = 230;
    const col = { item: left, qty: 340, price: 390, total: 470 };
    doc.rect(left, y - 6, right - left, 22).fill("#f3f4f6");
    doc.fillColor(dark).font("Helvetica-Bold").fontSize(10)
      .text("Item", col.item + 6, y)
      .text("Qty", col.qty, y, { width: 40, align: "right" })
      .text("Unit price", col.price, y, { width: 75, align: "right" })
      .text("Amount", col.total, y, { width: right - col.total - 6, align: "right" });
    y += 26;
    doc.font("Helvetica").fontSize(10);
    for (const it of order.items) {
      doc.fillColor(dark).text(`${latin(it.name)} (${latin(it.color)})`, col.item + 6, y, { width: 280 });
      doc.fillColor(grey).fontSize(8).text(it.product_id, col.item + 6, y + 13);
      doc.fillColor(dark).fontSize(10)
        .text(String(it.qty), col.qty, y, { width: 40, align: "right" })
        .text(money(it.unit_price), col.price, y, { width: 75, align: "right" })
        .text(money(it.line_total), col.total, y, { width: right - col.total - 6, align: "right" });
      y += 32;
      doc.moveTo(left, y - 6).lineTo(right, y - 6).strokeColor("#e5e7eb").stroke();
    }

    // Totals
    const row = (label, value, bold) => {
      doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(bold ? 12 : 10).fillColor(dark)
        .text(label, 300, y, { width: 110, align: "right" })
        .text(value, 415, y, { width: right - 415 - 6, align: "right" });
      y += bold ? 22 : 16;
    };
    y += 6;
    row("Subtotal", money(order.subtotal));
    row("Delivery", order.delivery_fee ? money(order.delivery_fee) : "FREE");
    row("TOTAL", money(order.total), true);

    // Payment instructions
    y += 20;
    doc.rect(left, y, right - left, order.payment_method === "cod" ? 60 : 110).fill("#f0fdfa");
    doc.fillColor(accent).font("Helvetica-Bold").fontSize(11).text("How to pay", left + 12, y + 10);
    doc.fillColor(dark).font("Helvetica").fontSize(10);
    if (order.payment_method === "cod") {
      doc.text(`Please keep ${money(order.total)} ready. You pay the courier when the parcel arrives.`, left + 12, y + 28, { width: right - left - 24 });
    } else {
      const b = shop.bank;
      doc.text(`Bank: ${latin(b.bank)}`, left + 12, y + 28)
        .text(`Branch: ${latin(b.branch)}`)
        .text(`Account name: ${latin(b.account_name)}`)
        .text(`Account number: ${latin(b.account_number)}`)
        .font("Helvetica-Bold").text(`Reference: ${order.id}   Amount: ${money(order.total)}`)
        .font("Helvetica").fillColor(grey).fontSize(9)
        .text("After paying, send a photo of the slip to this WhatsApp chat.");
    }

    doc.fillColor(grey).fontSize(8).text(`Thank you for shopping with ${latin(shop.name)}!`, left, 780, { width: right - left, align: "center" });
    doc.end();
  });
}

module.exports = { buildInvoice, money };
