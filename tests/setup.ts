/**
 * Test isolation: tap routes and poller owners live in a process-wide
 * registry so a plugin reload keeps them. Tests reuse the same token, chat
 * and message ids, so clear it before each test; otherwise a route left by an
 * earlier file (file order differs between machines) can answer a later
 * test's callback.
 */
import { beforeEach } from "bun:test";
import { resetTapRouting } from "../src/taps.ts";

beforeEach(resetTapRouting);
