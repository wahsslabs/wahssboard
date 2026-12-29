# The board on your phone and on other computers

Wahssboard runs on one computer, and the plan lives there. You can open that board on your phone, and an agent on another computer can work with the same cards. The computer with the board has to be on and awake.

**The board has no sign-in.** Whoever can reach it can read and change every project on it. Never put it on the internet, with a tunnel or an open port in the router, without something in front that asks who is there. The way below keeps it inside a private network of your own.

## Your phone, with Tailscale

[Tailscale](https://tailscale.com/) connects your own devices in a private network. It is one example, and the one we use ourselves. Wahssboard has no connection with the company.

1. Install Tailscale on the computer with the board and on the phone, and sign in to the same account on both.
2. Turn on MagicDNS and HTTPS for your network, as in [Tailscale's guide](https://tailscale.com/kb/1153/enabling-https). The name of the computer and of your network then end up in a public list of certificates, so do not have anything private in the computer's name.
3. On the computer, with the board running:

   ```bash
   tailscale serve --bg http://127.0.0.1:5004
   ```

   It keeps going in the background, also after a restart. To have the board itself start when you log in, see [Start Wahssboard when you log in](autostart.md).
4. `tailscale serve status` shows the address, like `https://my-computer.my-network.ts.net`. Open it on the phone.
5. To have it as an app on an iPhone, open the address in Safari and choose **Share** and then **Add to Home Screen**.

**Use `serve`, never `funnel`.** `tailscale funnel` puts the same address on the open internet, for everyone.

**Who can reach it:** everyone you let into your Tailscale network, unless its access rules say otherwise. If you share the network with others, read [about access rules](https://tailscale.com/kb/1018/acls) first.

To stop sharing the board, run the same command with `off` at the end, and see with `tailscale serve status` that it is gone.

With another private network, the address has to end in `.ts.net`, or be `localhost` or `127.0.0.1`. The board refuses other names, [to stop web pages from reaching it](../SECURITY.md#what-it-is-built-to-withstand).

## An agent on another computer

An agent on another computer in the same private network can use the board with the same commands. On that computer:

```bash
npm install -g wahssboard
export WAHSS_URL=https://my-computer.my-network.ts.net
wahss projects
```

Do not run `wahss start` or `wahss init` there: the board and the plans are on the first computer. For the MCP tools in Claude Code:

```bash
claude mcp add --scope user wahssboard -e WAHSS_URL=https://my-computer.my-network.ts.net -- wahss mcp
```

- **Say which project.** The folders are not the same on the two computers, so add `--project NAME` to the commands about cards, and tell the agent to do it too.
- **Keep the same version** of Wahssboard on both.
- **Commit the plan on the first computer.** That is where `PLAN.md` changes. If the project is on the other computer too, its copy of the plan is an old one until you pull.

## A chat on the web or on the phone

A chat runs with the company behind the model, and not on a device of yours, so a private network is not enough. [Reach your board from claude.ai](claude-ai.md) explains how to set up a tunnel with a sign-in. For an agent that works in the cloud on a copy of your code, see [Agents that cannot reach the board](cloud-sessions.md).
