/**
 * apps/web/lib/access-model.test.ts
 *
 * The client's access matrix. LOAD-BEARING pins:
 *   - founder / admin / builder see every workflow and the data streams
 *   - a member sees ONLY the workflows tagged with their department
 *   - a member with no (or an inactive → null) department sees nothing
 *   - members never reach data streams, whatever their department
 *   - every non-workflow, non-data-stream surface stays founder-only
 */

import { describe, expect, it } from 'vitest';

import {
  DATA_STREAM_SURFACES,
  DEPARTMENT,
  WORKFLOW_DEPARTMENTS,
  canAccessAdminSection,
  canAccessDataStreams,
  canAccessWorkflow,
  canSeeAdminSurface,
  type AccessSubject,
} from './access-model';

const WORKFLOWS = Object.keys(WORKFLOW_DEPARTMENTS);
const MEMBER_ROLES = ['client_user', 'operator'];

function subject(role: string, departmentKey: string | null = null): AccessSubject {
  return { role, departmentKey };
}

describe('wide-access roles', () => {
  it.each(['founder', 'admin', 'builder'])('%s sees every workflow and data stream', (role) => {
    for (const href of WORKFLOWS) expect(canAccessWorkflow(subject(role), href)).toBe(true);
    expect(canAccessDataStreams(role)).toBe(true);
    for (const href of DATA_STREAM_SURFACES) {
      expect(canSeeAdminSurface(subject(role), href)).toBe(true);
    }
    expect(canAccessAdminSection(subject(role))).toBe(true);
  });

  it('only founders see the owner surfaces (users, user types, audit, transcripts)', () => {
    for (const href of ['/admin/users', '/admin/user-types', '/admin/audit-log']) {
      expect(canSeeAdminSurface(subject('founder'), href)).toBe(true);
      expect(canSeeAdminSurface(subject('admin'), href)).toBe(false);
      expect(canSeeAdminSurface(subject('builder'), href)).toBe(false);
    }
  });
});

describe('members', () => {
  it('an Accounting member sees exactly the Accounting workflows', () => {
    // Packaged workflows (invoice-check) also need a signed-off production release.
    const acct = {
      ...subject('client_user', DEPARTMENT.accounting),
      liveStages: { 'invoice-check': 'production' },
    };
    for (const href of WORKFLOWS) {
      const tagged = (WORKFLOW_DEPARTMENTS[href] as readonly string[]).includes('accounting');
      expect(canAccessWorkflow(acct, href), href).toBe(tagged);
    }
    expect(canAccessWorkflow(acct, '/admin/invoice-check')).toBe(true);
  });

  it('an Operations member sees no Accounting workflow', () => {
    const ops = {
      ...subject('operator', DEPARTMENT.operations),
      liveStages: { 'invoice-check': 'production' },
    };
    expect(canAccessWorkflow(ops, '/admin/invoice-check')).toBe(false);
  });

  it.each(MEMBER_ROLES)('%s with no department sees nothing in /admin', (role) => {
    for (const href of WORKFLOWS) expect(canAccessWorkflow(subject(role), href)).toBe(false);
    expect(canAccessAdminSection(subject(role))).toBe(false);
  });

  it.each(MEMBER_ROLES)('%s never reaches data streams, even with a department', (role) => {
    expect(canAccessDataStreams(role)).toBe(false);
    for (const href of DATA_STREAM_SURFACES) {
      expect(canSeeAdminSurface(subject(role, DEPARTMENT.operations), href)).toBe(false);
    }
  });

  it('a member whose department has workflows reaches the /admin hub', () => {
    const acct = {
      ...subject('client_user', DEPARTMENT.accounting),
      liveStages: { 'invoice-check': 'production' },
    };
    expect(canAccessAdminSection(acct)).toBe(true);
  });

  it('a department with no tagged workflows reaches nothing', () => {
    expect(canAccessAdminSection(subject('client_user', DEPARTMENT.compliance))).toBe(false);
  });
});

describe('unknown hrefs', () => {
  it('are never workflows and default to founder-only', () => {
    expect(canAccessWorkflow(subject('builder'), '/admin/not-a-workflow')).toBe(false);
    expect(canSeeAdminSurface(subject('builder'), '/admin/not-a-surface')).toBe(false);
    expect(canSeeAdminSurface(subject('founder'), '/admin/not-a-surface')).toBe(true);
  });
});
