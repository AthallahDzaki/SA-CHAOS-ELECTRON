import assert from "node:assert/strict";
import test from "node:test";
import {
    TikTok,
    extractYouTubeVideoId,
    extractYouTubeVideoIdFromText,
    extractYouTubeTriggerFromMessage,
} from "../main/server/tiktok.js";
import { GeneralConfig } from "../main/server/shared.js";

function createMockHandler({ isDE = false, immuneActive = false } = {}) {
    const sent = [];
    const client = {
        readyState: 1,
        connectorMapping: {
            port: isDE ? 55992 : 42069,
            name: isDE ? "Definitive Edition" : "Classic",
        },
        send(payload) {
            sent.push(payload);
        },
    };

    const handler = {
        wsServer: { clients: new Set([client]) },
        voteMode: 0,
        spinCount: 0,
        isImmuneActive: () => immuneActive,
        triggerSpinwheel() {
            this.spinCount += 1;
        },
    };

    return {
        handler,
        sent,
        callOnMessage(data) {
            TikTok.prototype.onMessage.call(handler, data);
        },
    };
}

test("extractYouTubeVideoId parses valid 11-char IDs and full YouTube URLs", () => {
    assert.equal(extractYouTubeVideoId("dQw4w9WgXcQ"), "dQw4w9WgXcQ");
    assert.equal(extractYouTubeVideoId("  _aB1-2cD3eF  "), "_aB1-2cD3eF");
    assert.equal(
        extractYouTubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s"),
        "dQw4w9WgXcQ"
    );
    assert.equal(
        extractYouTubeVideoId("https://youtu.be/dQw4w9WgXcQ?si=abc123"),
        "dQw4w9WgXcQ"
    );
    assert.equal(
        extractYouTubeVideoId("youtube.com/watch?v=dQw4w9WgXcQ"),
        "dQw4w9WgXcQ"
    );
    assert.equal(
        extractYouTubeVideoId("https://www.youtube.com/shorts/dQw4w9WgXcQ"),
        "dQw4w9WgXcQ"
    );
});

test("extractYouTubeVideoId rejects invalid IDs and non-YouTube URLs", () => {
    assert.equal(extractYouTubeVideoId(""), null);
    assert.equal(extractYouTubeVideoId("short"), null);
    assert.equal(extractYouTubeVideoId("toolong12345"), null);
    assert.equal(extractYouTubeVideoId("invalid!@#$"), null);
    assert.equal(extractYouTubeVideoId("https://example.com/watch?v=dQw4w9WgXcQ"), null);
    assert.equal(extractYouTubeVideoId("https://www.youtube.com/watch?v=short"), null);
});

test("!pyt sends exact WebSocket payload for whitelisted user (case-insensitive & leading @)", () => {
    const { sent, callOnMessage } = createMockHandler({ isDE: false });

    callOnMessage({
        user: { uniqueId: "@Athallah.Dzaki", nickname: "Athallah" },
        comment: "  !PYT   dQw4w9WgXcQ  ",
    });

    assert.equal(sent.length, 1);
    const parsed = JSON.parse(sent[0]);
    assert.deepEqual(parsed, {
        type: "effect",
        data: {
            effectID: "effect_groovy_vehicle",
            audio_url: "https://audio.sa-chaos.id/yt-audio?id=dQw4w9WgXcQ&format=pcm",
            audio_format: "pcm",
            audio_volume: 1.0,
            audio_loop: false,
            duration: 600000,
            displayName: "Groovy Vehicle",
            subtext: "YouTube: dQw4w9WgXcQ (@athallah.dzaki)",
        },
    });
});

test("!pyt works with message field, full YouTube URL, and multiple consecutive calls", () => {
    const { sent, callOnMessage } = createMockHandler({ isDE: false });

    callOnMessage({
        uniqueId: "athallah.dzaki",
        message: "!pyt https://youtu.be/dQw4w9WgXcQ?t=10",
    });
    callOnMessage({
        uniqueId: "ATHALLAH.DZAKI",
        comment: "!pyt https://www.youtube.com/watch?v=9bZkp7q19f0",
    });

    assert.equal(sent.length, 2);
    assert.equal(JSON.parse(sent[0]).data.audio_url, "https://audio.sa-chaos.id/yt-audio?id=dQw4w9WgXcQ&format=pcm");
    assert.equal(JSON.parse(sent[1]).data.audio_url, "https://audio.sa-chaos.id/yt-audio?id=9bZkp7q19f0&format=pcm");
});

test("!pyt signs payload for Definitive Edition clients", () => {
    const { sent, callOnMessage } = createMockHandler({ isDE: true });

    callOnMessage({
        uniqueId: "athallah.dzaki",
        comment: "!pyt dQw4w9WgXcQ",
    });

    assert.equal(sent.length, 1);
    const envelope = JSON.parse(sent[0]);
    assert.equal(typeof envelope.sig, "string");
    assert.equal(typeof envelope.ts, "number");
    const inner = JSON.parse(envelope.data);
    assert.equal(inner.type, "effect");
    assert.equal(inner.data.effectID, "effect_groovy_vehicle");
    assert.equal(inner.data.subtext, "YouTube: dQw4w9WgXcQ (@athallah.dzaki)");
});

test("!pyt allows channel owner/streamer and ignores non-whitelisted users", () => {
    const prevOwner = GeneralConfig.Tiktok.owner;
    GeneralConfig.Tiktok.owner = "other_streamer";
    try {
        const { sent, callOnMessage } = createMockHandler({ isDE: false });

        callOnMessage({
            user: { uniqueId: "random_viewer" },
            comment: "!pyt dQw4w9WgXcQ",
        });
        callOnMessage({
            user: { uniqueId: "athallah.dzaki2" },
            comment: "!pyt dQw4w9WgXcQ",
        });
        assert.equal(sent.length, 0);

        callOnMessage({
            user: { uniqueId: "@Other_Streamer" },
            comment: "!pyt dQw4w9WgXcQ",
        });
        assert.equal(sent.length, 1);
        const parsed = JSON.parse(sent[0]);
        assert.equal(parsed.data.effectID, "effect_groovy_vehicle");
        assert.equal(parsed.data.subtext, "YouTube: dQw4w9WgXcQ (@other_streamer)");
    } finally {
        GeneralConfig.Tiktok.owner = prevOwner;
    }
});

test("!pyt ignores missing or invalid video IDs", () => {
    const { sent, callOnMessage } = createMockHandler({ isDE: false });

    callOnMessage({ uniqueId: "athallah.dzaki", comment: "!pyt" });
    callOnMessage({ uniqueId: "athallah.dzaki", comment: "!pyt   " });
    callOnMessage({ uniqueId: "athallah.dzaki", comment: "!pyt invalid_id" });
    callOnMessage({ uniqueId: "athallah.dzaki", comment: "!pyt https://example.com/watch?v=dQw4w9WgXcQ" });

    assert.equal(sent.length, 0);
});

test("extractYouTubeTriggerFromMessage parses natural 'putar' sentences with split or combined IDs", () => {
    assert.equal(extractYouTubeTriggerFromMessage("bang putar fJSk CNc KqZw dong"), "fJSkCNcKqZw");
    assert.equal(extractYouTubeTriggerFromMessage("putar fJSk CNc KqZw"), "fJSkCNcKqZw");
    assert.equal(extractYouTubeTriggerFromMessage("bang putar fJSkCNcKqZw ya"), "fJSkCNcKqZw");
    assert.equal(extractYouTubeTriggerFromMessage("BANG PUTAR   fJSk   CNc   KqZw   DONG"), "fJSkCNcKqZw");
    assert.equal(extractYouTubeTriggerFromMessage("tolong putar dQw 4w9 WgX cQ bang"), "dQw4w9WgXcQ");
    assert.equal(extractYouTubeTriggerFromMessage("bang putar https://youtu.be/fJSkCNcKqZw ya"), "fJSkCNcKqZw");
    assert.equal(extractYouTubeTriggerFromMessage("!pyt fJSk CNc KqZw"), "fJSkCNcKqZw");

    // Invalid lengths, chars, or non-matching words
    assert.equal(extractYouTubeTriggerFromMessage("bang putar fJSk CNc"), null);
    assert.equal(extractYouTubeTriggerFromMessage("bang putar fJSk CNc KqZw1"), null);
    assert.equal(extractYouTubeTriggerFromMessage("bang putar fJSkCNcKqZw123 ya"), null);
    assert.equal(extractYouTubeTriggerFromMessage("bang putar fJSk! CNc KqZw"), null);
    assert.equal(extractYouTubeTriggerFromMessage("bang memutar fJSk CNc KqZw"), null);
    assert.equal(extractYouTubeTriggerFromMessage("!putar"), null);
});

test("natural 'putar' trigger works in onMessage for athallah.dzaki and streamer, ignores others, and preserves !putar spinwheel", () => {
    const prevOwner = GeneralConfig.Tiktok.owner;
    GeneralConfig.Tiktok.owner = "streamer_pro";
    try {
        const { handler, sent, callOnMessage } = createMockHandler({ isDE: false });

        // Allowed: athallah.dzaki with split ID
        callOnMessage({
            user: { uniqueId: "@Athallah.Dzaki" },
            comment: "bang putar fJSk CNc KqZw dong",
        });

        // Allowed: streamer/owner with combined ID
        callOnMessage({
            user: { uniqueId: "streamer_pro" },
            comment: "bang putar fJSkCNcKqZw ya",
        });

        // Ignored: random viewer and athallah.dzaki2
        callOnMessage({
            user: { uniqueId: "random_viewer" },
            comment: "bang putar fJSk CNc KqZw dong",
        });
        callOnMessage({
            user: { uniqueId: "athallah.dzaki2" },
            comment: "putar fJSk CNc KqZw",
        });

        // Ignored: invalid length from allowed user
        callOnMessage({
            user: { uniqueId: "athallah.dzaki" },
            comment: "bang putar fJSk CNc dong",
        });

        // Existing !putar spinwheel command must NOT trigger YouTube
        callOnMessage({
            user: { uniqueId: "athallah.dzaki" },
            comment: "!putar",
        });

        assert.equal(sent.length, 2);
        assert.equal(handler.spinCount, 1);

        const first = JSON.parse(sent[0]);
        assert.equal(first.data.effectID, "effect_groovy_vehicle");
        assert.equal(first.data.audio_url, "https://audio.sa-chaos.id/yt-audio?id=fJSkCNcKqZw&format=pcm");
        assert.equal(first.data.subtext, "YouTube: fJSkCNcKqZw (@athallah.dzaki)");

        const second = JSON.parse(sent[1]);
        assert.equal(second.data.audio_url, "https://audio.sa-chaos.id/yt-audio?id=fJSkCNcKqZw&format=pcm");
        assert.equal(second.data.subtext, "YouTube: fJSkCNcKqZw (@streamer_pro)");
    } finally {
        GeneralConfig.Tiktok.owner = prevOwner;
    }
});
