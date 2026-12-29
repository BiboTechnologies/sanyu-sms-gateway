
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const AfricasTalking = require("africastalking");
const { initializeApp, cert } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");

const app = express();

app.use(cors({
    origin: process.env.ALLOWED_ORIGIN || "*"
}));

app.use(express.json({ limit: "100kb" }));

// Firebase Admin configuration
const serviceAccount = {
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n")
};

if (
    !serviceAccount.projectId ||
    !serviceAccount.clientEmail ||
    !serviceAccount.privateKey
) {
    throw new Error("Firebase Admin environment variables are missing.");
}

initializeApp({
    credential: cert(serviceAccount)
});

const firebaseAuth = getAuth();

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
        provider: "Africa's Talking",
        authentication: "Firebase"
    });
});

// Verify Firebase login token
async function verifyFirebaseUser(req, res, next) {
    try {
        const authHeader = req.headers.authorization || "";

        if (!authHeader.startsWith("Bearer ")) {
            return res.status(401).json({
                message: "Please log in to send SMS."
            });
        }

        const idToken = authHeader.substring(7);

        const decodedToken = await firebaseAuth.verifyIdToken(idToken, true);

        req.user = decodedToken;

        next();

    } catch (error) {
        console.error("AUTH ERROR:", error.message);

        return res.status(401).json({
            message: "Authentication failed. Please log in again."
        });
    }
}

// Send SMS - Firebase authentication required
app.post("/send-sms", verifyFirebaseUser, async (req, res) => {
    try {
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

        console.log(
            "SMS submitted:",
            numbers.length,
            "recipients. Firebase UID:",
            req.user.uid
        );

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
    console.log(`SANYU SMS Gateway running on port ${PORT}`);
});
