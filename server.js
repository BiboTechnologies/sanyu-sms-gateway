
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const AfricasTalking = require("africastalking");
const { initializeApp, cert } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getDatabase } = require("firebase-admin/database");

const app = express();

app.use(cors({
    origin: process.env.ALLOWED_ORIGIN || "*"
}));

app.use(express.json({ limit: "100kb" }));

// Firebase Admin
const serviceAccount = {
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n")
};

if (
    !serviceAccount.projectId ||
    !serviceAccount.clientEmail ||
    !serviceAccount.privateKey ||
    !process.env.FIREBASE_DATABASE_URL
) {
    throw new Error("Firebase Admin environment variables are missing.");
}

initializeApp({
    credential: cert(serviceAccount),
    databaseURL: process.env.FIREBASE_DATABASE_URL
});

const firebaseAuth = getAuth();
const db = getDatabase();

// Africa's Talking
const AT = AfricasTalking({
    apiKey: process.env.AT_API_KEY,
    username: process.env.AT_USERNAME
});

const sms = AT.SMS;

const BATCH_SIZE = 100;
const MAX_RECIPIENTS = 5000;
const CAMPAIGNS_PATH = "bodaProgram/smsCampaigns";

// Health check
app.get("/", (req, res) => {
    res.json({
        status: "online",
        service: "SANYU Hospital SMS Gateway",
        provider: "Africa's Talking",
        authentication: "Firebase",
        campaignProcessing: "background"
    });
});

// Firebase authentication
async function verifyFirebaseUser(req, res, next) {
    try {
        const authHeader = req.headers.authorization || "";

        if (!authHeader.startsWith("Bearer ")) {
            return res.status(401).json({
                message: "Please log in to send SMS."
            });
        }

        req.user = await firebaseAuth.verifyIdToken(
            authHeader.substring(7),
            true
        );

        next();

    } catch (error) {
        console.error("AUTH ERROR:", error.message);

        return res.status(401).json({
            message: "Authentication failed. Please log in again."
        });
    }
}

// Normalize Ugandan phone numbers
function normalizePhone(phone) {
    let number = String(phone).replace(/\D/g, "");

    if (number.startsWith("0")) {
        number = "256" + number.substring(1);
    }

    if (!/^256[37]\d{8}$/.test(number)) {
        throw new Error("Invalid Ugandan phone number: " + phone);
    }

    return "+" + number;
}

// Update campaign summary
async function updateCampaignSummary(campaignId) {
    const campaignRef = db.ref(
        `${CAMPAIGNS_PATH}/${campaignId}`
    );

    const snapshot = await campaignRef.child("batches").get();

    const batches = snapshot.val() || {};

    let submitted = 0;
    let queued = 0;
    let sending = 0;
    let unknown = 0;
    let failed = 0;

    Object.values(batches).forEach(batch => {
        if (batch.status === "submitted") submitted++;
        else if (batch.status === "queued") queued++;
        else if (batch.status === "sending") sending++;
        else if (batch.status === "unknown") unknown++;
        else if (batch.status === "failed") failed++;
    });

    let status = "queued";

    if (sending > 0) {
        status = "sending";
    } else if (queued > 0) {
        status = submitted > 0 ? "sending" : "queued";
    } else if (unknown > 0 || failed > 0) {
        status = submitted > 0 ? "partially_submitted" : "review_required";
    } else {
        status = "completed";
    }

    await campaignRef.update({
        status,
        submittedBatches: submitted,
        queuedBatches: queued,
        sendingBatches: sending,
        unknownBatches: unknown,
        failedBatches: failed,
        updatedAt: Date.now()
    });
}

// Send one queued batch
async function processBatch(campaignId, batchId) {
    const batchRef = db.ref(
        `${CAMPAIGNS_PATH}/${campaignId}/batches/${batchId}`
    );

    // Claim the batch so another worker cannot claim it.
    const claim = await batchRef.transaction(batch => {
        if (!batch || batch.status !== "queued") {
            return;
        }

        batch.status = "sending";
        batch.startedAt = Date.now();

        return batch;
    });

    if (!claim.committed) return;

    const batch = claim.snapshot.val();

    try {
        const options = {
            to: batch.recipients.map(normalizePhone),
            message: batch.message
        };

        if (process.env.AT_SENDER_ID) {
            options.senderId = process.env.AT_SENDER_ID;
        }

        const result = await sms.send(options);

        await batchRef.update({
            status: "submitted",
            submittedAt: Date.now(),
            recipientCount: batch.recipients.length,
            recipients: null
        });

        console.log(
            "Campaign batch submitted:",
            campaignId,
            batchId
        );

    } catch (error) {
        console.error("BATCH ERROR:", campaignId, batchId, error);

        // Do not automatically retry: provider acceptance may be uncertain.
        await batchRef.update({
            status: "unknown",
            error: error.message || "Submission outcome uncertain.",
            updatedAt: Date.now()
        });
    }

    await updateCampaignSummary(campaignId);
}

// Background worker
let workerRunning = false;

async function runWorker() {
    if (workerRunning) return;

    workerRunning = true;

    try {
        const snapshot = await db.ref(CAMPAIGNS_PATH).get();

        if (!snapshot.exists()) return;

        const campaigns = snapshot.val();

        for (const [campaignId, campaign] of Object.entries(campaigns)) {
            const batches = campaign.batches || {};

            for (const [batchId, batch] of Object.entries(batches)) {
                if (batch.status === "queued") {
                    await processBatch(campaignId, batchId);
                }
            }
        }

    } catch (error) {
        console.error("WORKER ERROR:", error);
    } finally {
        workerRunning = false;
    }
}

// Recover batches interrupted by a server restart.
// An interrupted submission is marked unknown, never automatically resent.
async function recoverInterruptedBatches() {
    const snapshot = await db.ref(CAMPAIGNS_PATH).get();

    if (!snapshot.exists()) return;

    const campaigns = snapshot.val();

    for (const [campaignId, campaign] of Object.entries(campaigns)) {
        const batches = campaign.batches || {};
        let changed = false;

        for (const [batchId, batch] of Object.entries(batches)) {
            if (batch.status === "sending") {
                await db.ref(
                    `${CAMPAIGNS_PATH}/${campaignId}/batches/${batchId}`
                ).update({
                    status: "unknown",
                    error: "Server restarted during submission. Check provider records before retrying.",
                    updatedAt: Date.now()
                });

                changed = true;
            }
        }

        if (changed) {
            await updateCampaignSummary(campaignId);
        }
    }
}

// Create a background SMS campaign
app.post("/campaigns", verifyFirebaseUser, async (req, res) => {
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

        if (
            recipients.length > MAX_RECIPIENTS ||
            message.length > 1000
        ) {
            return res.status(400).json({
                message: "Campaign limit exceeded."
            });
        }

        const numbers = [...new Set(recipients.map(normalizePhone))];

        const campaignRef = db.ref(CAMPAIGNS_PATH).push();
        const campaignId = campaignRef.key;

        const batches = {};

        for (let i = 0; i < numbers.length; i += BATCH_SIZE) {
            const batchId = String(
                Math.floor(i / BATCH_SIZE)
            );

            batches[batchId] = {
                status: "queued",
                message: message.trim(),
                recipients: numbers.slice(i, i + BATCH_SIZE),
                recipientCount: Math.min(
                    BATCH_SIZE,
                    numbers.length - i
                ),
                createdAt: Date.now()
            };
        }

        await campaignRef.set({
            campaignId,
            createdBy: req.user.uid,
            totalRecipients: numbers.length,
            totalBatches: Object.keys(batches).length,
            submittedBatches: 0,
            queuedBatches: Object.keys(batches).length,
            sendingBatches: 0,
            unknownBatches: 0,
            failedBatches: 0,
            status: "queued",
            createdAt: Date.now(),
            updatedAt: Date.now(),
            batches
        });

        // Wake the background worker.
        setImmediate(runWorker);

        return res.json({
            success: true,
            campaignId,
            status: "queued",
            recipients: numbers.length,
            batches: Object.keys(batches).length,
            message: "Campaign saved and queued for background sending."
        });

    } catch (error) {
        console.error("CAMPAIGN ERROR:", error);

        return res.status(400).json({
            success: false,
            message: error.message || "Campaign creation failed."
        });
    }
});

// Get campaign progress
app.get("/campaigns/:campaignId", verifyFirebaseUser, async (req, res) => {
    try {
        const snapshot = await db.ref(
            `${CAMPAIGNS_PATH}/${req.params.campaignId}`
        ).get();

        if (!snapshot.exists()) {
            return res.status(404).json({
                message: "Campaign not found."
            });
        }

        const campaign = snapshot.val();

        if (campaign.createdBy !== req.user.uid) {
            return res.status(403).json({
                message: "You cannot access this campaign."
            });
        }

        const batches = Object.entries(campaign.batches || {}).map(
            ([id, batch]) => ({
                id,
                status: batch.status,
                recipientCount: batch.recipientCount,
                error: batch.error || null
            })
        );

        return res.json({
            success: true,
            campaignId: campaign.campaignId,
            status: campaign.status,
            totalRecipients: campaign.totalRecipients,
            totalBatches: campaign.totalBatches,
            submittedBatches: campaign.submittedBatches || 0,
            queuedBatches: campaign.queuedBatches || 0,
            sendingBatches: campaign.sendingBatches || 0,
            unknownBatches: campaign.unknownBatches || 0,
            failedBatches: campaign.failedBatches || 0,
            batches
        });

    } catch (error) {
        console.error("STATUS ERROR:", error);

        return res.status(500).json({
            message: "Could not retrieve campaign status."
        });
    }
});

// Start server and worker
const PORT = process.env.PORT || 3000;

app.listen(PORT, async () => {
    console.log(`SANYU SMS Gateway running on port ${PORT}`);

    try {
        await recoverInterruptedBatches();
        await runWorker();

        setInterval(runWorker, 5000);

        console.log("Background SMS worker started.");

    } catch (error) {
        console.error("WORKER STARTUP ERROR:", error);
    }
});
