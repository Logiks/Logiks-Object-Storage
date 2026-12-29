# Quickstart

A local installation with a self-signed certificate, from nothing to a stored file.

Needs Node.js 22.12 or newer, `openssl` and `curl`.

## 1. Install and configure

```bash
npm ci
cp .env.example .env
node scripts/generate-master-key.js        # paste the line into .env
node scripts/dev-cert.js                   # writes certs/ and prints two more lines
```

Put the printed `TLS_CERT_FILE` and `TLS_KEY_FILE` lines into `.env` too.

No certificate wanted (development or UAT)? Skip `dev-cert.js`, set `REQUIRE_HTTPS=false`, and use `http://` in the addresses below without `--cacert`. See [without a certificate](bootstrap.md#without-a-certificate-development-and-uat).

## 2. Create the first administrator

```bash
node scripts/create-superadmin.js admin
```

The password is shown once, works for one sign-in and must be changed then.

## 3. Start

```bash
npm start
```

| Address | Purpose |
|---|---|
| `https://localhost:8080` | Object API |
| `https://localhost:8081` | Console and admin API (this machine only, by default) |

Your browser will warn about the certificate. Either accept it, or trust `certs/ca.pem`.

## 4. Set up a tenant

Superadmins manage tenants and users but, by default, cannot change tenant data. So:

1. Sign in to the console as `admin` and choose a new password.
2. **Tenants → New tenant**.
3. **Users → New user**, role *Tenant administrator* for that tenant. Note the one-time password.
4. Sign out, then sign in as the tenant administrator.
5. **Applications → New application**.
6. **Access keys → New access key**. Copy the secret: it is shown once.

(For a one-person installation you can set `SUPERADMIN_TENANT_WRITE=true` and do all of this as `admin`.)

## 5. Store a file

With a **bearer** key:

```bash
export LOS_KEY='<key id>.<secret>'
curl --cacert certs/ca.pem -H "Authorization: Bearer $LOS_KEY" -X PUT https://localhost:8080/api/v1/buckets/demo
echo 'hello' | curl --cacert certs/ca.pem -H "Authorization: Bearer $LOS_KEY" -T - https://localhost:8080/api/v1/objects/demo/hello.txt
curl --cacert certs/ca.pem -H "Authorization: Bearer $LOS_KEY" https://localhost:8080/api/v1/objects/demo/hello.txt
```

With a **signed (HMAC)** key and the Python client:

```bash
export LOS_URL=https://localhost:8080 LOS_KEY_ID='<key id>' LOS_SECRET='<secret>' LOS_CA_FILE=certs/ca.pem
python3 docs/clients/logiks_storage.py create-bucket demo
echo 'hello' | python3 docs/clients/logiks_storage.py put demo hello.txt -
python3 docs/clients/logiks_storage.py get demo hello.txt -
```

Next: [integration](integration.md), [running it for real](bootstrap.md), [every setting](configuration.md).
