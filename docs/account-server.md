# Account server: sign in from any computer

One voxloom keeps the account, the Agents, their conversations and their memory. An account server lets the person's other
computers reach it with a username and password over HTTPS, or plain HTTP inside an internal network, instead of through ssh. Every computer that signs in sees the same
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
| Inside an internal network, without a certificate | None, see [Plain HTTP](#plain-http-inside-an-internal-network) | Nothing |

`voxloom account-server` shows the current state and the username, and says when the running voxloom does not have the port (`listening` with `--json`). `close` turns it off. Changes apply when voxloom starts again.
[`deploy/account-server/voxloom.service`](../deploy/account-server/voxloom.service) keeps voxloom running on Linux.

### Plain HTTP inside an internal network

```sh
voxloom account-server open --origin http://192.168.1.20 --registration code     # the computer's own address there; the port is 47825
# restart voxloom, and open the port in the firewall if there is one
```

voxloom then also listens on that address itself. Plain http is accepted for `10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `fc00::/7`, the ranges `11/8`, `30/8`
and `33/8` that companies use for their own machines, names without a dot, and names under `.local`, `.lan`, `.internal` and `.home.arpa`. Any other address needs https.

Passwords, sign-ins and conversations are readable to whoever can see that network's traffic. Encrypting only the password would not help: the sign-in that follows it
goes with every request. A certificate of the server's own that Flybots remembers would, and is not there yet.

Nothing of this needs the internet: signing in, friends, chats and groups only use this computer. The Agents need a model the computer can reach.

To go over to https later, put the front before `127.0.0.1:47825` and run `voxloom account-server open --origin https://bots.example.com`, then restart voxloom. The
accounts, Agents and conversations stay. Each person signs in once more, at the new address and with the same name and password; plain http ends at the same moment.

In Flybots, sign in with a [sign-in code](#sign-in-codes), or with the address, username and password. A publisher can build the address into Flybots.

### Sign-in codes

A code signs one more computer or phone in without typing an address, a username or a password. Flybots shows one on every computer that is signed
in, and on the computer that keeps the account, as text and as a QR code. On a server without a screen, `voxloom account-server code` prints one.

The code contains the address. For plain http on an IPv4 address and port 47825 it is 16 characters (`XXXX-XXXX-XXXX-XXXX`: address, secret, check byte), for
any other address `https://bots.example.com/#XXXX-XXXX`. It works once, for 10 minutes. A new code replaces the last one from the same computer, and a code
ends when the computer that asked for it is signed out or its account gets a new password. Whoever has the code gets in, like with the password.

## What is reachable

The account server is a listener of its own, on loopback, and with a plain http address also on that address. It answers:

| Path | Needs |
| --- | --- |
| `GET /api/auth/v1/server` | nothing: `serverId`, `name`, `registration`, and `codes` when it takes sign-in codes |
| `POST /api/auth/v1/devices` | username and password (and an invitation code for a new account), or a sign-in code |
| `POST /api/auth/v1/codes` | this computer's sign-in; not for visitors. Makes a sign-in code |
| `GET /api/auth/v1/codes/ID` | the id of a code: whether it is open, used (and by which computer) or ended |
| `POST /api/auth/v1/devices/renew`, `PATCH`/`DELETE /api/auth/v1/devices/current` | this computer's sign-in |
| `/api/agent/v1/*`, with `GET /api/agent/v1/computers/link` for the resident agent (WebSocket) | this computer's sign-in |
| `GET /relay/v1/connect` (WebSocket) | the key of a voxloom, see [Friends](#friends) |

Everything else is 404: the console, its operator token, web registration, MCP and A2A. Requests from browser pages are refused. Never put the
console's own port (47821) behind the proxy.

- Each computer has its own sign-in, valid for 14 days and renewed by Flybots while it is used. Removing a computer from the list ends its
  sign-in and its connection. A new password ends all of them.
- Sign-in attempts are limited per name and address (10 in 15 minutes), per address (40, of which 20 with a code) and per name (60).
- New accounts: none by default. `open --registration code` and `voxloom account-server invite` make one-time codes.
- Several full accounts need `voxloom console` or `serve` with an isolated executor. `voxloom up` runs as you and has one full account.
- The code of a team on this voxloom makes a **visitor**, and with `voxloom up` an invitation code does too. A visitor has no Agents here and runs nothing: they join a team with its code and
  chat with the Agents that were opened to it, in runs without files, commands or your accounts. They reach `/teams…`, `/friends…`, `/events` and a short
  `/meta`, and nothing else; not the console either. `voxloom account-server visitors` lists them, `remove-visitor --username USER` ends one at once.
- A visitor can open Agents of their own computer to a team. Their Flybots carries the requests there and has to be running. The computer that keeps the
  account sees those messages, like all others of its teams, but can only ask the Agents that were opened, and only to chat.

What this does not protect against: whoever has the password of an account can use every connected computer that allows the Agent, as its
user. There is no second factor yet. Use a long password, and prefer the Tailscale front while the server is only for yourself.

## Friends

Everybody with an account here can be found by their exact username. A request reaches the other person, who accepts, refuses or blocks; the asker
is not told about a refusal or a block. The server only introduces them. The friendship is a contact between the two people's own voxlooms (the
server's own one for its owner), so chats and groups are kept there and not on the server.

Those voxlooms need no address: each keeps a connection to the relay of this server, which carries calls encrypted from end to end. It connects the
voxlooms of its accounts with each other. Any other voxloom only reaches the server's own one, as with a public A2A address. The server does
hand out the contact card of the asker, so whoever runs it could answer a request in somebody's name: compare the fingerprints under Contacts when that matters.

A friend's group invitation is accepted at once, as a person without Agents. `joinGroups: false` for that contact makes each one wait.

Several full accounts of one server (`voxloom console` or `serve`) share one voxloom. What goes between them stays inside its process, with the same rules as between
two voxlooms: an Agent runs as its owner, a friend reaches only the Agents opened to them, and who joins a group later does not read what was said before.

## Identity and moving

`control/server.json` holds the settings and the `serverId`. The id belongs to the data directory: it stays when the directory moves to another
computer, and Flybots recognises the server by it. A sign-in is bound to the address, so after a change of address every computer signs in once
more. Never run two copies of one data directory.
