# Reach your board from claude.ai

Optional, and off until you set it up. Claude Code and other tools on your own computer do not need this: they use `wahss` or the local MCP server.

claude.ai connects to custom connectors from Anthropic's servers, not from your computer. For the web app and the mobile app to reach your board, it therefore needs an address on the internet. This guide gives it one with your own Cloudflare account:

```
claude.ai → Cloudflare Access (sign-in) → Cloudflare Tunnel → remote process on 127.0.0.1 → Wahssboard server
```

## Before you decide

**You open this path, and you are responsible for it.** Wahssboard is provided as is.

- Everyone you allow can read every card in every registered project, archives included. With `writes` on, they can change them too.
- The content passes through Cloudflare and Anthropic. Cloudflare can read it in plain text on the way.
- The computer has to be awake. When it sleeps, the connector does not answer.

You need a domain whose DNS is on Cloudflare, a Cloudflare Zero Trust team, `cloudflared` installed, and a clone of this repository with Wahssboard running. The examples use `board.example.com` and port 5013. Replace the values with your own.

**Follow the order.** The sign-in comes before the address. Otherwise the address is open to anyone for a while.

## 1. Create the sign-in

In the Cloudflare dashboard, under **Zero Trust > Access controls > Applications**:

1. Create a self-hosted application with the public hostname `board.example.com`. Leave the path empty, so that the whole hostname is protected.
2. Add one policy with the action Allow that includes only your own email address. Everything else is denied by default.
3. Edit the application, open **Advanced settings** and turn on **Managed OAuth**. This lets claude.ai sign in through Access.
   - **Allowed redirect URIs:** `https://claude.ai/api/mcp/auth_callback`, and nothing else.
   - **Allow localhost clients** and **Allow loopback clients:** off.
   - **Grant session duration:** how long before you have to sign in again. Cloudflare recommends one to two weeks.
4. Under **Additional settings**, copy the **Application Audience (AUD) Tag**.

Cloudflare moves things around in the dashboard. If a name does not match, see [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/) and [self-hosted applications](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/).

## 2. Configure the remote process

```bash
mkdir -p ~/.wahss
```

Create `~/.wahss/remote.json`. Your team name, for `issuer`, is under **Zero Trust > Settings**:

```json
{
  "port": 5013,
  "wahssboardUrl": "http://127.0.0.1:5004",
  "hostnames": ["board.example.com"],
  "access": {
    "issuer": "https://your-team.cloudflareaccess.com",
    "audience": ["the AUD tag from step 1"]
  },
  "allow": { "emails": ["you@example.com"] },
  "writes": false
}
```

```bash
chmod 600 ~/.wahss/remote.json
```

Then start it from the repository:

```bash
node bin/wahss-mcp-http.ts
```

Leave it running and continue in a new terminal. It prints one line with its address and port when it is up.

It listens on 127.0.0.1 only and checks every call again: the hostname, the signed proof from Access, and that the email is on your list. Access is the first lock and this is the second. The process refuses to start if a setting is missing, misspelled or invalid, and the message says which one.

`writes` is `false` until you change it, so claude.ai can read cards but not change them.

## 3. Open the tunnel

```bash
cloudflared tunnel login
```

```bash
cloudflared tunnel create wahssboard
```

The second command prints the tunnel's id and the path to its credentials file. Use that path below. Create `~/.cloudflared/config.yml` with **only these lines**:

```yaml
tunnel: TUNNEL-ID
credentials-file: PATH-TO/TUNNEL-ID.json
ingress:
  - hostname: board.example.com
    service: http://127.0.0.1:5013
  - service: http_status:404
```

**Point the tunnel at the remote process (5013), never at the board (5004).** The board has no sign-in of its own. A tunnel can reach anything your computer can reach, so do not add rules for other services here.

If you already have a tunnel configured in that file, keep it and save this one under another name. Then pass it with `cloudflared tunnel --config PATH run wahssboard` below, and with `--ingress PATH` in step 4.

Give the tunnel its address and start it:

```bash
cloudflared tunnel route dns wahssboard board.example.com
```

```bash
cloudflared tunnel run wahssboard
```

Both processes stop when you close their terminal or restart the computer. Start them again, or set them up as services.

`tunnel login` left a `cert.pem` in `~/.cloudflared`. It can create and delete tunnels and change DNS records, and it is not needed to run the tunnel. Remove it if nothing else on the computer uses it. You get a new one by running `cloudflared tunnel login` again. The credentials file is needed. Keep it private.

## 4. Check that it is closed

Open another terminal in the repository folder and run:

```bash
node tools/remote-check.ts
```

The script reads the tunnel configuration and calls your address without signing in, on several paths and with a forged proof. Every check should start with `OK`, followed by a summary line. If a line says `FAIL`, stop the tunnel and correct it before you go on. `fetch failed` right after step 3 usually means that the new address is not visible yet: wait a minute and run the script again. Run the script again after every change in Cloudflare or in the tunnel configuration.

## 5. Connect claude.ai

1. In claude.ai, open **Customize > Connectors**, choose **Add**, then **Add custom connector**. On Team and Enterprise, an owner adds it in the organization settings.
2. Enter `https://board.example.com/mcp`.
3. Choose **OAuth** as the sign-in method, with **Automatic registration (DCR)**.
4. Sign in with the email address you allowed.

Ask Claude which projects are on your board. When reading works and you want claude.ai to change cards as well, set `"writes": true` and restart the remote process. If Claude does not see the new tools, remove the connector and add it again.

Every tool call is written to `~/.wahss/remote-access.jsonl` with the time, tool, project, card, result and who made it. The text of the cards is not logged.

## Turn it off

Stop `cloudflared` and the remote process. Nothing on the internet can reach your computer through the tunnel after that. The board, `wahss` and the local MCP server keep working.

To remove it for good, delete things in this order: the connector in claude.ai, the DNS record, the tunnel (`cloudflared tunnel delete wahssboard`), and the Access application last. If you removed `cert.pem`, run `cloudflared tunnel login` again before you delete the tunnel.

## When something does not work

| What you see | Likely cause |
|---|---|
| The process does not start | A setting in `remote.json`. The message names it |
| claude.ai says it cannot connect | The tunnel or the remote process is not running, the computer sleeps, or Cloudflare's bot protection blocks Anthropic's calls to your domain |
| Signing in works, but every call is refused | The remote process prints the reason in brackets in its terminal. `identity`: the email is not in `allow`. `host`: the name is not in `hostnames`. `no-assertion`: the Access application does not cover this hostname. `assertion:…`: usually a wrong `audience` or `issuer` |
| `503 (jwks)` in the same place | It could not fetch the public keys from your Access team. Check the team name in `issuer`, then the network |
| Claude can read but not write | `writes` is `false` |
