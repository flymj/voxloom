# Account server: sign in from any computer

One voxloom keeps the account, the Agents, their conversations and their memory. An account server lets the person's other
computers reach it with a username and password over HTTPS, instead of through ssh. Every computer that signs in sees the same
Agents and conversations; a computer whose person allows it is also one the Agent can work on.

## Set it up

On the computer that stays on, with `voxloom up` having run at least once:

```sh
voxloom account-server password                               # asks for the new password and shows the username
voxloom account-server open --origin https://bots.example.com
# restart voxloom, then put an HTTPS front before 127.0.0.1:47825
```

Choose the front:

| Situation | Front | What the internet can reach |
| --- | --- | --- |
| Only your own computers | Tailscale: `tailscale serve --bg 47825`, and its `https://NAME.TAILNET.ts.net` as the origin | Nothing |
| A server with a public address and a name | Caddy with [`deploy/account-server/Caddyfile`](../deploy/account-server/Caddyfile) | Ports 443 and 80 of Caddy |
| No public address | Cloudflare Tunnel to `http://127.0.0.1:47825` | The tunnel's name; Cloudflare sees the traffic |

`voxloom account-server` shows the current state and the username, and says when the running voxloom does not have the port (`listening` with `--json`). `close` turns it off. Changes apply when voxloom starts again.
[`deploy/account-server/voxloom.service`](../deploy/account-server/voxloom.service) keeps voxloom running on Linux.

In Flybots, sign in with the address, username and password. A publisher can build the address into Flybots.

## What is reachable

The account server is a listener of its own, on loopback only. It answers:

| Path | Needs |
| --- | --- |
| `GET /api/auth/v1/server` | nothing: `serverId`, `name`, `registration` |
| `POST /api/auth/v1/devices` | username and password (and an invitation code for a new account) |
| `POST /api/auth/v1/devices/renew`, `PATCH`/`DELETE /api/auth/v1/devices/current` | this computer's sign-in |
| `/api/agent/v1/*`, with `GET /api/agent/v1/computers/link` for the resident agent (WebSocket) | this computer's sign-in |

Everything else is 404: the console, its operator token, web registration, MCP and A2A. Requests from browser pages are refused. Never put the
console's own port (47821) behind the proxy.

- Each computer has its own sign-in, valid for 14 days and renewed by Flybots while it is used. Removing a computer from the list ends its
  sign-in and its connection. A new password ends all of them.
- Sign-in attempts are limited per name and address (10 in 15 minutes), per address (40) and per name (60).
- New accounts: none by default. `open --registration code` and `voxloom account-server invite` make one-time codes.
- Several full accounts need `voxloom console` or `serve` with an isolated executor. `voxloom up` runs as you and has one full account.
- With `voxloom up`, an invitation code, or the code of a team on this voxloom, makes a **visitor**. A visitor has no Agents here and runs nothing: they join a team with its code and
  chat with the Agents that were opened to it, in runs without files, commands or your accounts. They reach `/teams…`, `/events` and a short
  `/meta`, and nothing else; not the console either. `voxloom account-server visitors` lists them, `remove-visitor --username USER` ends one at once.
- A visitor can open Agents of their own computer to a team. Their Flybots carries the requests there and has to be running. The computer that keeps the
  account sees those messages, like all others of its teams, but can only ask the Agents that were opened, and only to chat.

What this does not protect against: whoever has the password of an account can use every connected computer that allows the Agent, as its
user. There is no second factor yet. Use a long password, and prefer the Tailscale front while the server is only for yourself.

## Identity and moving

`control/server.json` holds the settings and the `serverId`. The id belongs to the data directory: it stays when the directory moves to another
computer, and Flybots recognises the server by it. A sign-in is bound to the address, so after a change of address every computer signs in once
more. Never run two copies of one data directory.
