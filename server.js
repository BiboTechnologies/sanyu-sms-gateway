
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const AfricasTalking = require("africastalking");

const app = express();

app.use(cors({
    origin: process.env.ALLOWED_ORIGIN || "*"
}));

app.use(express.json({ limit: "100kb" }));

// Africa's Talking configuration
const AT = AfricasTalking({
    apiKey: process.env.AT_API_KEY,
    username: process.env.AT_USERNAME
});

const sms = AT.SMS;

// Health check
app.get("/", (req, res) => {
    res.json({
        status: "online",
        service: "SANYU Hospital SMS Gateway",
        provider: "Africa's Talking"
    });
});

// Send SMS
app.post("/send-sms", async (req, res) => {
    try {
        // Gateway authentication
        const token = req.headers["x-sms-token"];

        if (!process.env.SMS_GATEWAY_TOKEN ||
            token !== process.env.SMS_GATEWAY_TOKEN) {
            return res.status(401).json({
                message: "Unauthorized request."
            });
        }

        const { message, recipients } = req.body;

        if (
            typeof message !== "string" ||
            !message.trim() ||
            !Array.isArray(recipients) ||
            recipients.length === 0
        ) {
            return res.status(400).json({
                message: "Message and recipients are required."
            });
        }

        if (recipients.length > 500 || message.length > 1000) {
            return res.status(400).json({
                message: "Message or recipient limit exceeded."
            });
        }

        // Normalize Ugandan phone numbers
        const numbers = [...new Set(recipients)].map(phone => {
            let number = String(phone).replace(/\D/g, "");

            if (number.startsWith("0")) {
                number = "256" + number.substring(1);
            }

            if (!/^256[37]\d{8}$/.test(number)) {
                throw new Error("Invalid Ugandan phone number: " + phone);
            }

            return "+" + number;
        });

        // Prepare SMS
        const options = {
            to: numbers,
            message: message.trim()
        };

        if (process.env.AT_SENDER_ID) {
            options.senderId = process.env.AT_SENDER_ID;
        }

        // Submit to Africa's Talking
        const result = await sms.send(options);

        console.log("SMS submitted:", numbers.length);

        return res.json({
            success: true,
            message: "SMS request submitted.",
            recipients: numbers.length,
            result: result
        });

    } catch (error) {
        console.error("SMS ERROR:", error);

        return res.status(500).json({
            success: false,
            message: error.message || "SMS sending failed."
        });
    }
});

// Start server
const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
    console.log(
        `SANYU SMS Gateway running on port ${PORT}`
    );
});
