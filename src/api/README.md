# api

HTTP adapter (Fastify 5). Fastify types stop at this boundary.

Responsibilities:

- Create the Fastify instance, register routes, and configure request IDs and logging (T008, T032).
- Validate untrusted request data at the boundary with Zod, then call an application use case.
- Map typed application errors to stable HTTP status codes and error codes (`STACK.md` §8).
- Health endpoints: `GET /health/live`, `GET /health/ready`.

Rules:

- No business logic and no SQL. A controller parses, delegates, and maps the result.
- Domain and application modules must never import this directory or Fastify.
