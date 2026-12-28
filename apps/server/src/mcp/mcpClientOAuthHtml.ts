import { rawAsset } from "../rawAsset.ts";

const template = rawAsset("mcp/mcpClientOAuthCallback.raw.html");

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/gu,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
  );

export function renderMcpClientOAuthCallbackPage(
  input:
    | {
        readonly ok: true;
        readonly server: string;
        readonly nonce: string;
      }
    | {
        readonly ok: false;
        readonly server: string;
        readonly detail: string;
        readonly nonce: string;
      },
): string {
  const title = input.ok ? `Signed in to ${input.server}` : "Sign-in failed";
  const heading = input.ok ? "You're signed in" : "Sign-in couldn't finish";
  const description = input.ok
    ? `Connected to ${input.server}. You can close this tab and return to T3 Code.`
    : input.detail;
  const values: Record<string, string> = {
    title: escapeHtml(title),
    heading: escapeHtml(heading),
    description: escapeHtml(description),
    nonce: escapeHtml(input.nonce),
    status: input.ok ? "success" : "failure",
    icon: input.ok ? "m5 12 4 4L19 6" : "m6 6 12 12M6 18 18 6",
  };
  return template.replace(/__([a-z]+)__/g, (_, key: string) => values[key]!);
}
