/// <reference lib="dom" />
import { join } from "node:path";
import { expect, test } from "@playwright/test";

/*
 * Desktop Safari (WebKit, Mac profile) against the owner-only stack: the sign-in
 * form the owner uses on the Mac. Show/Hide reveals what was typed (the usual
 * cause of a "wrong passphrase" on a different keyboard), a wrong passphrase
 * reports the attempts left, and the session survives a reload.
 */

const PASS = process.env.DEPLOY_OWNER_PASSPHRASE ?? "";
const SHOTS = join(import.meta.dirname, "../docs/screenshots");

test("desktop Safari: reveal toggle, no autocorrect, attempts left, then sign in and stay signed in", async ({ page, context }) => {
  expect(PASS.length).toBeGreaterThan(15);
  await page.goto("/");
  await expect(page).toHaveURL(/\/login$/);
  const input = page.getByTestId("owner-passphrase");
  await expect(input).toHaveAttribute("type", "password");
  await expect(input).toHaveAttribute("autocapitalize", "off");
  await expect(input).toHaveAttribute("autocorrect", "off");
  await expect(input).toHaveAttribute("spellcheck", "false");
  await input.fill("Typed On A Mac");
  await page.getByTestId("owner-reveal").click();
  await expect(input).toHaveAttribute("type", "text");
  await expect(input).toHaveValue("Typed On A Mac");
  await page.screenshot({ path: join(SHOTS, "deploy-desktop-safari-login.png") });
  await page.getByTestId("owner-reveal").click();
  await expect(input).toHaveAttribute("type", "password");
  await page.getByTestId("owner-submit").click();
  await expect(page.getByTestId("owner-error")).toContainText(/Wrong passphrase\. \d attempts? left/);
  await input.fill(PASS);
  await page.getByTestId("owner-submit").click();
  await expect(page.getByTestId("account")).toContainText("Playing as", { timeout: 30_000 });
  const cookie = (await context.cookies()).find((c) => c.name === "arena_session");
  expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Strict" });
  await page.reload();
  await expect(page.getByTestId("account")).toContainText("Playing as");
  await expect(page.getByTestId("connection")).toHaveText("Connected");
});
