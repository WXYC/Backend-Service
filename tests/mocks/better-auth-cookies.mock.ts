// Mock for better-auth/cookies (ESM-only, see jest.unit.config.ts)
import { jest } from '@jest/globals';

export const setSessionCookie = jest.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
