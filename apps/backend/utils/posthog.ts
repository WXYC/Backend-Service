import { PostHog } from 'posthog-node';

let postHogClient: PostHog | null = null;

export function getPostHogClient(): PostHog {
  if (!postHogClient) {
    postHogClient = new PostHog(process.env.POSTHOG_API_KEY ?? '', {
      host: 'https://us.i.posthog.com',
    });
  }
  return postHogClient;
}

let servicesPostHogClient: PostHog | null = null;

/**
 * The client for this service's own events in the shared Services PostHog project, on the token the error reporter
 * uses. {@link getPostHogClient} writes to another project.
 *
 * @returns `null` when `POSTHOG_ERRORS_API_KEY` is unset or blank.
 */
export function getServicesPostHogClient(): PostHog | null {
  const apiKey = process.env.POSTHOG_ERRORS_API_KEY;
  if (!servicesPostHogClient && apiKey) {
    servicesPostHogClient = new PostHog(apiKey, { host: process.env.POSTHOG_HOST || 'https://us.i.posthog.com' });
  }
  return servicesPostHogClient;
}

/** Send what the Services client still holds, within `timeoutMs`. Never rejects, and builds no client. */
export async function shutdownServicesPostHogClient(timeoutMs: number): Promise<void> {
  try {
    await servicesPostHogClient?.shutdown(timeoutMs);
  } catch (error) {
    console.warn('Failed to flush Services PostHog events:', (error as Error).message);
  }
}
