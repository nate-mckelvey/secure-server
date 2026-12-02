/**
 * e2e/helpers.ts — shared bits for the Playwright suite.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { expect, type Page } from '@playwright/test';

export const ROLES = ['founder', 'admin', 'builder', 'operator', 'client_user'] as const;
export type Role = (typeof ROLES)[number];

interface RunFile {
  users: Record<Role, { email: string; password: string }>;
  subject: { id: number; email: string };
}

function runFile(): RunFile {
  return JSON.parse(readFileSync(resolve(__dirname, '.auth', 'run.json'), 'utf8')) as RunFile;
}

export function credentials(role: Role): { email: string; password: string } {
  return runFile().users[role];
}

/** The password-less user the admin user-action specs act on. */
export function subjectUser(): { id: number; email: string } {
  return runFile().subject;
}

export function storageStatePath(role: Role): string {
  return resolve(__dirname, '.auth', `${role}.json`);
}

export async function signInWithPassword(page: Page, email: string, password: string) {
  await page.goto('/auth/signin');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in with email' }).click();
}

/** Text Next.js or our error boundaries render when a page breaks. */
const BROKEN_PAGE_TEXT = [
  'Application error',
  'Something went wrong',
  'Unhandled Runtime Error',
  'Internal Server Error',
];

/**
 * Visit `path`, fail on an HTTP error, an uncaught page error or an error
 * boundary, and return the final URL path.
 */
export async function expectPageHealthy(page: Page, path: string): Promise<string> {
  const pageErrors: string[] = [];
  const onError = (err: Error) => pageErrors.push(err.message);
  page.on('pageerror', onError);
  try {
    const res = await page.goto(path, { waitUntil: 'domcontentloaded' });
    expect(res, `${path}: no response`).not.toBeNull();
    expect(res!.status(), `${path}: HTTP status`).toBeLessThan(400);
    await page.waitForLoadState('load');
    const body = await page.locator('body').innerText();
    for (const text of BROKEN_PAGE_TEXT) {
      expect(body, `${path}: page shows "${text}"`).not.toContain(text);
    }
    expect(pageErrors, `${path}: uncaught page errors`).toEqual([]);
    return new URL(page.url()).pathname;
  } finally {
    page.off('pageerror', onError);
  }
}

/** Assert `path` renders the branded 404 for the current session. */
export async function expectNotFound(page: Page, path: string) {
  const res = await page.goto(path, { waitUntil: 'domcontentloaded' });
  expect(res?.status(), `${path}: expected 404`).toBe(404);
}
