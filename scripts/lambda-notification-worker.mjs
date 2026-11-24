import {createSqsHandler} from '../lib/sqs-notification-consumer.mjs';

// Node.js 22 Lambda handler: scripts/lambda-notification-worker.handler.
// Importing this module does not connect, send, migrate or start a poll loop.
export const handler=createSqsHandler();
