import crypto from "crypto";
import { GeneralConfig } from "./shared.js";

// Kunci rahasia HMAC-SHA256 bersama antara Electron dan C++ CleoWebSocket
export const HMAC_SECRET = "SA_CHAOS_SECURE_PAYLOAD_SIGNING_KEY_v1_9a4e3d2f1b8a5e7c";

/**
 * Memeriksa apakah game client saat ini adalah Definitive Edition (GTA SA:DE atau GTA VC:DE).
 * Fitur security/signing aktif untuk:
 * - GTA SA Definitive Edition (port 55992 / SA-CHAOS-DE)
 * - GTA Vice City Definitive Edition (port 55992 / SA-CHAOS-VICECITY / VC-DE)
 * - Seluruh socket client yang terhubung pada port 55992 ("Definitive Edition")
 * Untuk Classic (port 42069), tanda tangan kriptografis TIDAK diaktifkan (format JSON plain biasa).
 */
export function isDefinitiveEdition(client = null) {
    // 1. Prioritas Utama: Cek port socket client yang terhubung
    if (client && client.connectorMapping) {
        if (client.connectorMapping.port === 55992 || client.connectorMapping.name === "Definitive Edition") {
            return true;
        }
        if (client.connectorMapping.port === 42069 || client.connectorMapping.name === "Classic") {
            return false;
        }
    }

    // 2. Cek produk aktif dari GeneralConfig jika socket client tidak spesifik
    const product = String(GeneralConfig?.General?.Product || "").toUpperCase();

    // Jika produk eksplisit adalah Classic (non-DE) -> jangan gunakan signature
    if (product.includes("CLASSIC") || product === "SA-CHAOS") {
        return false;
    }

    // Aktif untuk GTA SA:DE dan GTA VC:DE
    if (
        product.includes("DE") ||
        product.includes("VICECITY") ||
        product.includes("VICE") ||
        product.includes("VC") ||
        product === "SA-CHAOS-DE" ||
        product === "SA-CHAOS-VICECITY"
    ) {
        return true;
    }

    return false;
}

// Memeriksa khusus GTA SA Definitive Edition (misal untuk parameter server khusus SA seperti tornado/rain of cars)
export function isSADefinitiveEdition(client = null) {
    const product = String(GeneralConfig?.General?.Product || "").toUpperCase();
    if (product.includes("VICECITY") || product.includes("VICE") || product.includes("VC")) {
        return false;
    }
    return isDefinitiveEdition(client);
}

/**
 * Menghasilkan pesan terenkapsulasi dengan tanda tangan kriptografis (HMAC-SHA256).
 * Struktur wire:
 * {
 *   "sig": "<hex_hmac>",
 *   "ts": <unix_seconds>,
 *   "data": "<raw_json_string>"
 * }
 */
export function signMessage(data) {
    const rawData = typeof data === "string" ? data : JSON.stringify(data);
    const ts = Math.floor(Date.now() / 1000);
    const toSign = `${ts}:${rawData}`;
    const sig = crypto.createHmac("sha256", HMAC_SECRET).update(toSign).digest("hex");

    return JSON.stringify({
        sig: sig,
        ts: ts,
        data: rawData
    });
}

/**
 * Mengirim pesan ke target client/server.
 * HANYA menandatangani (HMAC-SHA256) jika target adalah Definitive Edition (GTA SA:DE atau GTA VC:DE pada port 55992).
 * Jika Classic (port 42069), pesan dikirim dalam format JSON string biasa tanpa envelope.
 */
export function sendSigned(target, data) {
    if (!target) return;
    const plainJson = typeof data === "string" ? data : JSON.stringify(data);

    // Mirror effect payloads to SA-CHAOS GTA SA Mobile TCP bridge when connected
    if (global.mobileBridge && typeof global.mobileBridge.sendPayload === "function") {
        global.mobileBridge.sendPayload(data);
    }

    const deliver = (client) => {
        if (!client || client.readyState !== 1) return;
        if (isDefinitiveEdition(client)) {
            client.send(signMessage(data));
        } else {
            client.send(plainJson);
        }
    };

    if (target.clients && typeof target.clients.forEach === "function") {
        target.clients.forEach(deliver);
    } else if (typeof target.forEach === "function") {
        target.forEach(deliver);
    } else if (typeof target.send === "function") {
        deliver(target);
    }
}
