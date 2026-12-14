# SA-CHAOS Donation Relay Server

Relay server ringan (Express + WebSocket) untuk meneruskan webhook donasi dari **Saweria, SociaBuzz, Trakteer, Tako, Bagibagi, dan Custom** ke aplikasi desktop `SA-CHAOS-ELECTRON` tanpa memerlukan ngrok/tunnel di PC user.

## 1. Install & Jalankan di VPS

```bash
cd donation-relay
npm install
node server.js
```

## 2. Reverse Proxy HTTPS (Nginx + Certbot)

Saweria, Trakteer, dan SociaBuzz mewajibkan URL HTTPS. Contoh konfigurasi Nginx untuk subdomain `relay.domainmu.com`:

```nginx
server {
    listen 80;
    server_name relay.domainmu.com;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 86400;
    }
}
```

Lalu aktifkan SSL dengan Certbot:

```bash
sudo certbot --nginx -d relay.domainmu.com
```

## 3. Endpoint

- **Health Check**: `GET https://relay.domainmu.com/health`
- **WebSocket (Electron)**: `wss://relay.domainmu.com/ws?key=<USER_KEY>&webhookSecret=<OPTIONAL_SECRET>`
- **Webhook Saweria**: `POST https://relay.domainmu.com/webhook/saweria/<USER_KEY>`
- **Webhook SociaBuzz**: `POST https://relay.domainmu.com/webhook/sociabuzz/<USER_KEY>`
- **Webhook Trakteer**: `POST https://relay.domainmu.com/webhook/trakteer/<USER_KEY>`
- **Webhook Tako**: `POST https://relay.domainmu.com/webhook/tako/<USER_KEY>`
- **Webhook Bagibagi**: `POST https://relay.domainmu.com/webhook/bagibagi/<USER_KEY>`
- **Test Simulasi**: `POST https://relay.domainmu.com/webhook/test/<USER_KEY>`

Jika `WebhookSecret` diisi di aplikasi Electron, verifikasi otomatis mendukung:
- Query param `?secret=<SECRET>`
- Header `X-Webhook-Token` (Trakteer), `x-sociabuzz-token` (SociaBuzz), `x-tako-token`, `x-bagibagi-token`, `x-relay-secret`
- HMAC-SHA256 `Saweria-Callback-Signature`
