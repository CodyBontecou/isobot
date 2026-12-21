import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import type { ImapAccount } from "./config.js";
import type { DiscordApi } from "./discordApi.js";
import type { Reporter } from "./reporters.js";

/**
 * How reporter updates go out (reporters.ts). Kept apart from the duty so it can be tested without a network.
 */

/** A Discord reply to the reporter's message, pinging only them. */
export function discordReplier(api: DiscordApi) {
  return async (channelId: string, messageId: string, content: string): Promise<void> => {
    await api.request("POST", `/channels/${channelId}/messages`, {
      content: content.slice(0, 2000),
      message_reference: { message_id: messageId, fail_if_not_exists: false },
      allowed_mentions: { parse: [], replied_user: true },
    });
  };
}

/** Whether a person (not the bot) reacted `emoji` on a message: a bot-added control counts only once someone adds theirs. */
export function stopChecker(api: DiscordApi, emoji = "🛑") {
  return async (channelId: string, messageId: string): Promise<boolean> => {
    const message = await api.request<{ reactions?: { count: number; me: boolean; emoji: { name: string | null } }[] }>("GET", `/channels/${channelId}/messages/${messageId}`);
    const reaction = message.reactions?.find(r => r.emoji.name === emoji);
    return Boolean(reaction && reaction.count > (reaction.me ? 1 : 0));
  };
}

/** SMTP for an IMAP account: Gmail's for Gmail, else ISOBOT_IMAP_SMTP_HOST (on the same suffix). */
export function smtpHost(account: ImapAccount, env: NodeJS.ProcessEnv = process.env, suffix = ""): string | null {
  if (account.host === "imap.gmail.com") return "smtp.gmail.com";
  return env[`ISOBOT_IMAP_SMTP_HOST${suffix}`]?.trim() || null;
}

/**
 * A reply in the email's thread, to its sender only (never to addresses in the body or in Cc), from the account it
 * came to. The address, subject and thread ids are read from the mailbox now: the runner keeps only where the mail is.
 */
export function emailReplier(accounts: ImapAccount[], env: NodeJS.ProcessEnv = process.env) {
  return async (email: NonNullable<Reporter["email"]>, text: string): Promise<void> => {
    const index = accounts.findIndex(a => a.user.toLowerCase() === email.account.toLowerCase());
    if (index < 0) throw new Error(`no IMAP account ${email.account} on this runner`);
    const account = accounts[index];
    const host = smtpHost(account, env, index === 0 ? "" : `_${index + 1}`);
    if (!host) throw new Error(`no SMTP host for ${account.user} (set ISOBOT_IMAP_SMTP_HOST)`);
    const original = await readEnvelope(account, email);
    const references = [...original.references, original.messageId].filter(Boolean).join(" ");
    const transport = nodemailer.createTransport({ host, port: 465, secure: true, auth: { user: account.user, pass: account.password } });
    try {
      await transport.sendMail({
        from: account.user,
        to: original.from,
        subject: /^re:/i.test(original.subject) ? original.subject : `Re: ${original.subject || "your feedback"}`,
        text,
        ...(original.messageId ? { inReplyTo: original.messageId, references } : {}),
      });
    } finally {
      transport.close();
    }
  };
}

async function readEnvelope(account: ImapAccount, email: NonNullable<Reporter["email"]>): Promise<{ from: string; subject: string; messageId: string; references: string[] }> {
  const client = new ImapFlow({ host: account.host, port: account.port, secure: true, logger: false, auth: { user: account.user, pass: account.password } });
  await client.connect();
  try {
    const mailbox = await client.mailboxOpen(account.mailbox, { readOnly: true });
    if (String(mailbox.uidValidity) !== email.uidValidity) throw new Error("the mailbox was rebuilt since (UIDVALIDITY changed); the email can't be found");
    const message = await client.fetchOne(String(email.uid), { envelope: true, headers: ["references"] }, { uid: true });
    if (!message || !message.envelope) throw new Error("the email is gone from the mailbox");
    const from = message.envelope.from?.[0]?.address;
    if (!from) throw new Error("the email has no sender address");
    const references = message.headers ? (/^references:\s*([\s\S]*)$/im.exec(message.headers.toString())?.[1] ?? "").split(/\s+/).filter(r => /^<.+>$/.test(r)) : [];
    return { from, subject: message.envelope.subject ?? "", messageId: message.envelope.messageId ?? "", references };
  } finally {
    await client.logout().catch(() => undefined);
  }
}

interface AscReviews {
  data?: { id: string; attributes?: { reviewerNickname?: string; title?: string }; relationships?: { response?: { data?: unknown } } }[];
}

/**
 * A developer response to an App Store review. The public feed's review id isn't App Store Connect's, so the review is
 * found among the app's newest 200 by nickname and title. One that already has a response (the owner answered) is
 * left alone: a new response would replace theirs.
 */
export function appStoreReplier(asc: (args: string[]) => Promise<{ ok: boolean; stdout: string; output: string }>) {
  return async (review: NonNullable<Reporter["appstore"]>, text: string): Promise<"sent" | "answered" | "missing"> => {
    const list = await asc(["reviews", "--app", review.appId, "--sort", "-createdDate", "--limit", "200", "--include-response", "--output", "json"]);
    if (!list.ok) throw new Error(`asc reviews failed: ${list.output.trim().slice(-300)}`);
    const parsed = JSON.parse(list.stdout.split("\n")[0]) as AscReviews;
    const found = findReview(parsed.data ?? [], review);
    if (!found) return "missing";
    if (found.relationships?.response?.data) return "answered";
    const sent = await asc(["reviews", "respond", "--review-id", found.id, "--response", text.slice(0, 5900), "--output", "json"]);
    if (!sent.ok) throw new Error(`asc reviews respond failed: ${sent.output.trim().slice(-300)}`);
    return "sent";
  };
}

export function findReview<T extends { attributes?: { reviewerNickname?: string; title?: string } }>(reviews: T[], review: NonNullable<Reporter["appstore"]>): T | null {
  const norm = (s: string | undefined) => (s ?? "").trim().toLowerCase();
  const matches = reviews.filter(r => norm(r.attributes?.reviewerNickname) === norm(review.nickname) && norm(r.attributes?.title) === norm(review.title));
  // Two reviews with the same nickname and title can't be told apart: answer neither.
  return matches.length === 1 ? matches[0] : null;
}
