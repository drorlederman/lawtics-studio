import { describe, expect, it } from 'vitest';
import {
  canCreateCase,
  canEditCase,
  canManageMembers,
  canShareCase,
  caseRoleAllowed,
  maxCaseRoleFor,
  normalizeEmail,
  wouldRemoveLastAdmin,
} from '../src/lib/roles';

describe('org roles', () => {
  it('only active admins manage members', () => {
    expect(canManageMembers({ role: 'admin', status: 'active' })).toBe(true);
    expect(canManageMembers({ role: 'admin', status: 'suspended' })).toBe(false);
    expect(canManageMembers({ role: 'partner', status: 'active' })).toBe(false);
    expect(canManageMembers(null)).toBe(false);
  });

  it('admins and partners open cases', () => {
    expect(canCreateCase({ role: 'partner', status: 'active' })).toBe(true);
    expect(canCreateCase({ role: 'editor', status: 'active' })).toBe(false);
    expect(canCreateCase({ role: 'viewer', status: 'active' })).toBe(false);
  });

  it('only case owners who are partners/admins share', () => {
    const partner = { role: 'partner', status: 'active' } as const;
    expect(canShareCase(partner, 'owner')).toBe(true);
    expect(canShareCase(partner, 'editor')).toBe(false);
    expect(canShareCase({ role: 'editor', status: 'active' }, 'owner')).toBe(false);
  });
});

describe('case role ceilings', () => {
  it('maps org role to max case role', () => {
    expect(maxCaseRoleFor('admin')).toBe('owner');
    expect(maxCaseRoleFor('editor')).toBe('editor');
    expect(maxCaseRoleFor('viewer')).toBe('viewer');
  });

  it('prevents giving viewers edit access', () => {
    expect(caseRoleAllowed('viewer', 'editor')).toBe(false);
    expect(caseRoleAllowed('viewer', 'viewer')).toBe(true);
    expect(caseRoleAllowed('editor', 'owner')).toBe(false);
    expect(caseRoleAllowed('partner', 'owner')).toBe(true);
  });
});

describe('last admin protection', () => {
  it('blocks demoting or suspending the only admin', () => {
    expect(wouldRemoveLastAdmin(['a'], 'a', 'partner', 'active')).toBe(true);
    expect(wouldRemoveLastAdmin(['a'], 'a', 'admin', 'suspended')).toBe(true);
    expect(wouldRemoveLastAdmin(['a'], 'a', 'admin', 'active')).toBe(false);
    expect(wouldRemoveLastAdmin(['a', 'b'], 'a', 'viewer', 'active')).toBe(false);
    expect(wouldRemoveLastAdmin(['a'], 'b', 'viewer', 'active')).toBe(false);
  });
});

it('normalizes emails', () => {
  expect(normalizeEmail('  Dror@Example.COM ')).toBe('dror@example.com');
});

describe('canEditCase', () => {
  it('matches the rules: case editor/owner, not an org viewer', () => {
    expect(canEditCase({ role: 'editor', status: 'active' }, 'editor')).toBe(true);
    expect(canEditCase({ role: 'partner', status: 'active' }, 'owner')).toBe(true);
    expect(canEditCase({ role: 'viewer', status: 'active' }, 'editor')).toBe(false);
    expect(canEditCase({ role: 'admin', status: 'active' }, undefined)).toBe(false);
    expect(canEditCase({ role: 'editor', status: 'suspended' }, 'editor')).toBe(false);
    expect(canEditCase({ role: 'editor', status: 'active' }, 'viewer')).toBe(false);
  });
});
