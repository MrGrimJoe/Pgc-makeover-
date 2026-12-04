import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const headers = readFileSync('public/_headers', 'utf8');
const csp = (headers.match(/Content-Security-Policy:\s*([^\n]+)/) ?? [])[1] ?? '';
const directive = (name: string) => (csp.match(new RegExp(`(?:^|;\\s*)${name}\\s+([^;]+)`)) ?? [])[1]?.split(/\s+/) ?? [];

describe('Content-Security-Policy for Shorts', () => {
  it('lets the page frame only the privacy-enhanced embed (plus the sign-up challenge it already allowed)', () => {
    const frame = directive('frame-src');
    expect(frame).toContain('https://www.youtube-nocookie.com');
    expect(frame).toContain('https://challenges.cloudflare.com');
    expect(frame).not.toContain('https://www.youtube.com');
    expect(frame).not.toContain('*');
  });
  it('lets thumbnails load from the provider image host and nowhere else new', () => {
    const img = directive('img-src');
    expect(img).toContain('https://i.ytimg.com');
    expect(img).not.toContain('*');
    expect(img).not.toContain('https:');
  });
  it('does not open script or connect access to the provider: the player runs inside its own frame', () => {
    expect(directive('script-src').join(' ')).not.toMatch(/youtube|google/);
    expect(directive('connect-src').join(' ')).not.toMatch(/youtube|google/);
  });
});
