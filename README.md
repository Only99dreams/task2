# Fault-Tolerant Payment System Demo

This project is a Node.js payment-processing demo that shows how to build a safer payment flow using:

- Idempotency keys
- MongoDB persistence
- Provider timeout handling
- Network/provider failure handling
- Reconciliation for late or missing provider confirmations
- Event logging for audit trails

The main implementation lives in `payment-system.js`.

## Table of Contents

- [Fault-Tolerant Payment System Demo](#fault-tolerant-payment-system-demo)
  - [Table of Contents](#table-of-contents)
  - [Overview](#overview)
  - [Core Features](#core-features)
    - [Idempotent Payment Initiation](#idempotent-payment-initiation)
    - [Fault-Tolerant Provider Calls](#fault-tolerant-provider-calls)
    - [Persistent Payment State](#persistent-payment-state)
    - [Reconciliation](#reconciliation)
    - [Audit Logging](#audit-logging)
  - [Project Structure](#project-structure)
  - [How the System Works](#how-the-system-works)
  - [Payment Data Model](#payment-data-model)
    - [Payment Fields](#payment-fields)
    - [Supported Statuses](#supported-statuses)
    - [Event Log Shape](#event-log-shape)
  - [Mock Payment Provider](#mock-payment-provider)
    - [Supported Provider Simulations](#supported-provider-simulations)
  - [Payment Processing Flow](#payment-processing-flow)
    - [Input Shape](#input-shape)
    - [Input Fields](#input-fields)
    - [Processing Steps](#processing-steps)
  - [Failure Handling](#failure-handling)
    - [Provider Timeout](#provider-timeout)
    - [Network Failure](#network-failure)
    - [Provider Decline or Provider Error](#provider-decline-or-provider-error)
    - [Unknown Error](#unknown-error)
  - [Idempotency Behavior](#idempotency-behavior)
    - [Retry Response Example](#retry-response-example)
  - [Reconciliation Engine](#reconciliation-engine)
    - [Discrepancy Types](#discrepancy-types)
      - [`LATE_CONFIRMATION`](#late_confirmation)
      - [`OVERCHARGE_RISK_OR_DATA_MISMATCH`](#overcharge_risk_or_data_mismatch)
      - [`ORPHAN_PROVIDER_TRANSACTION`](#orphan_provider_transaction)
  - [Demo Scenarios](#demo-scenarios)
    - [1. Successful Payment](#1-successful-payment)
    - [2. Provider Timeout](#2-provider-timeout)
    - [3. Network Failure](#3-network-failure)
    - [4. Provider Error](#4-provider-error)
    - [5. Idempotency Retry](#5-idempotency-retry)
    - [6. Reconciliation](#6-reconciliation)
  - [Requirements](#requirements)
  - [Installation](#installation)
  - [Environment Variables](#environment-variables)
  - [Running the Demo](#running-the-demo)
  - [Expected Output](#expected-output)
  - [Limitations](#limitations)
  - [Suggested Improvements](#suggested-improvements)
  - [Summary](#summary)

## Overview

Payment systems must handle unreliable networks, provider delays, user retries, and inconsistent state between an application database and the external payment provider.

This demo models those concerns with a small but practical payment workflow:

1. A payment request is received with an `idempotencyKey`.
2. The system checks if that key has already been processed.
3. If it is new, the payment is saved in MongoDB as `pending`.
4. The mock payment provider is called.
5. The result is saved as `confirmed`, `failed`, or left as `pending`.
6. A reconciliation process later compares internal payment records with the provider ledger.
7. An audit trail is printed for each payment.

## Core Features

### Idempotent Payment Initiation

The system prevents duplicate processing by checking whether a payment with the same `idempotencyKey` already exists.

If the same key is submitted again, the system returns the existing payment state instead of charging again.

### Fault-Tolerant Provider Calls

The provider call is wrapped in a timeout using `Promise.race()`. This lets the application stop waiting after a configured client timeout while avoiding unsafe automatic retries.

### Persistent Payment State

Payments are stored in MongoDB using Mongoose. Each payment stores its status, provider reference, and event history.

### Reconciliation

The reconciliation engine compares MongoDB records against the mock provider ledger to detect:

- Late confirmations
- Missing provider transactions
- Internal/provider status mismatches
- Orphan provider transactions

### Audit Logging

Every payment keeps an `eventLog` array containing important lifecycle events, timestamps, and details.

## Project Structure

```text
.
├── payment-system.js   # Main payment system, mock provider, reconciliation, and demo runner
├── package.json        # Project metadata and dependencies
├── .env                # Environment variables, usually MongoDB connection string
└── README.md           # Project documentation
```

## How the System Works

The project is divided into five major sections:

1. `Schema & Models`
2. `Mock Provider`
3. `Payment Processor`
4. `Reconciliation Engine`
5. `Test / Demo Runner`

## Payment Data Model

The MongoDB payment document is defined with Mongoose.

### Payment Fields

| Field | Type | Description |
| --- | --- | --- |
| `orderId` | `String` | Application order identifier. |
| `idempotencyKey` | `String` | Unique key used to prevent duplicate payment processing. |
| `amount` | `Number` | Payment amount. In the demo, values appear to be stored as minor units such as cents/kobo. |
| `status` | `String` | Current payment status. |
| `providerTxRef` | `String` or `null` | Payment provider transaction reference. |
| `eventLog` | `Array` | Audit trail of payment events. |
| `createdAt` | `Date` | Creation timestamp. |
| `updatedAt` | `Date` | Last update timestamp. |

### Supported Statuses

```js
['pending', 'confirmed', 'failed', 'refunded']
```

### Event Log Shape

Each event log entry contains:

| Field | Type | Description |
| --- | --- | --- |
| `event` | `String` | Event name, such as `initiated`, `confirmed`, or `failed`. |
| `timestamp` | `Date` | Time the event was recorded. |
| `details` | `Mixed` | Flexible metadata about the event. |

Example:

```js
{
  event: 'confirmed',
  timestamp: '2026-05-29T12:00:00.000Z',
  details: {
    providerTxRef: 'prov_123456789_abc',
    settledAt: '2026-05-29T12:00:00.000Z'
  }
}
```

## Mock Payment Provider

The `MockProvider` class simulates an external payment provider.

It maintains an in-memory `ledger` using JavaScript's `Map`.

```js
this.ledger = new Map();
```

The provider exposes one main method:

```js
provider.charge({ idempotencyKey, amount, simulate })
```

### Supported Provider Simulations

| `simulate` Value | Behavior |
| --- | --- |
| `success` | Creates a successful provider transaction. |
| `timeout` | Waits longer than the client timeout and then throws a timeout error. |
| `network` | Throws a network failure error. |
| `provider_error` | Returns a failed provider response. |

## Payment Processing Flow

The core payment function is:

```js
initiatePayment(provider, input)
```

### Input Shape

```js
{
  orderId: 'ORD-001',
  idempotencyKey: 'key-success',
  amount: 5000,
  simulate: 'success',
  clientTimeoutMs: 2000
}
```

### Input Fields

| Field | Required | Description |
| --- | --- | --- |
| `orderId` | Yes | The order being paid for. |
| `idempotencyKey` | Yes | Unique request key used to prevent duplicate charges. |
| `amount` | Yes | Payment amount. |
| `simulate` | No | Mock provider behavior to simulate. |
| `clientTimeoutMs` | No | Client timeout in milliseconds. Defaults to `2000`. |

### Processing Steps

1. Check for an existing payment with the same `idempotencyKey`.
2. If found, return the existing payment status and mark the response as a retry.
3. If not found, create a new `pending` payment.
4. Add an `initiated` event to the audit log.
5. Call the provider using a timeout boundary.
6. If the provider succeeds, mark the payment as `confirmed`.
7. If the provider fails, mark the payment as `failed`.
8. If the provider times out, keep the payment as `pending`.
9. Save the final state to MongoDB.
10. Return a payment response.

## Failure Handling

The system handles different failure types differently.

### Provider Timeout

If the provider call exceeds the client timeout, the payment remains `pending`.

This is intentional. A timeout does not prove the provider failed. The provider may still process the payment after the client stops waiting.

Automatic retry is avoided because it could double-charge the customer.

Stored event details:

```js
{
  reason: 'provider_timeout',
  recoverable: true,
  retryAdvice: 'await_reconciliation'
}
```

### Network Failure

Network failures are marked as `failed`.

Stored event details:

```js
{
  reason: 'network_failure',
  recoverable: false
}
```

### Provider Decline or Provider Error

If the provider returns a failed response, the payment is marked as `failed`.

Example:

```js
{
  reason: 'PROVIDER_DECLINED: Insufficient funds'
}
```

### Unknown Error

Unexpected errors are marked as `failed` and logged with the error message.

## Idempotency Behavior

Idempotency is enforced using the `idempotencyKey` field.

The schema marks it as unique:

```js
idempotencyKey: { type: String, required: true, unique: true }
```

Before creating a payment, the processor checks:

```js
const existing = await Payment.findOne({ idempotencyKey });
```

If a payment already exists, the system returns the existing payment state instead of calling the provider again.

### Retry Response Example

```js
{
  idempotencyKey: 'key-timeout',
  status: 'pending',
  providerTxRef: null,
  isRetry: true,
  message: 'Request previously timed out. Reconciliation recommended.'
}
```

This protects users from duplicate charges when they retry a request after a timeout or slow response.

## Reconciliation Engine

The reconciliation function is:

```js
reconcile(provider, Payment)
```

It compares internal MongoDB payment records with the provider's ledger.

### Discrepancy Types

#### `LATE_CONFIRMATION`

Occurs when the internal payment is still `pending`, but the provider ledger says the transaction succeeded.

The system automatically resolves this by changing the internal payment status to `confirmed`.

#### `OVERCHARGE_RISK_OR_DATA_MISMATCH`

Occurs when the internal payment is marked `confirmed`, but the provider transaction is missing or not successful.

This requires manual review.

Recommended action:

```text
REFUND_OR_FLAG_FOR_REVIEW
```

#### `ORPHAN_PROVIDER_TRANSACTION`

Occurs when the provider has a transaction that is not linked to any internal payment record.

Recommended action:

```text
INVESTIGATE_IDEMPOTENCY_KEY
```

## Demo Scenarios

The `runDemo()` function executes a complete demo with the following cases.

### 1. Successful Payment

Input:

```js
{
  orderId: 'ORD-001',
  idempotencyKey: 'key-success',
  amount: 5000,
  simulate: 'success'
}
```

Expected result:

```js
{
  status: 'confirmed',
  isRetry: false
}
```

### 2. Provider Timeout

Input:

```js
{
  orderId: 'ORD-002',
  idempotencyKey: 'key-timeout',
  amount: 7500,
  simulate: 'timeout'
}
```

Expected result:

```js
{
  status: 'pending',
  providerTxRef: null,
  isRetry: false
}
```

### 3. Network Failure

Input:

```js
{
  orderId: 'ORD-003',
  idempotencyKey: 'key-network',
  amount: 3000,
  simulate: 'network'
}
```

Expected result:

```js
{
  status: 'failed',
  providerTxRef: null,
  isRetry: false
}
```

### 4. Provider Error

Input:

```js
{
  orderId: 'ORD-004',
  idempotencyKey: 'key-error',
  amount: 1200,
  simulate: 'provider_error'
}
```

Expected result:

```js
{
  status: 'failed',
  isRetry: false
}
```

### 5. Idempotency Retry

The demo retries `key-timeout` with `simulate: 'success'`.

Because the key already exists, the system does not call the provider again. It returns the existing pending payment.

Expected result:

```js
{
  status: 'pending',
  isRetry: true,
  message: 'Request previously timed out. Reconciliation recommended.'
}
```

### 6. Reconciliation

The demo manually inserts a simulated provider success:

```js
provider.ledger.set('prov_simulated_success', {
  status: 'success',
  amount: 7500,
  idempotencyKey: 'key-timeout'
});
```

It then attaches that provider reference to the pending payment and runs reconciliation.

Expected behavior:

- The pending payment is detected as a late confirmation.
- The internal payment is updated to `confirmed`.
- A reconciliation event is added to the audit trail.

## Requirements

- Node.js 18 or newer recommended
- npm
- MongoDB database
- Mongoose

## Installation

Install project dependencies:

```bash
npm install
```

If `package.json` does not already include Mongoose, install it:

```bash
npm install mongoose
```

## Environment Variables

The code reads the MongoDB connection string from:

```text
MONGO_URI
```

Recommended `.env` example:

```env
MONGO_URI=mongodb+srv://username:password@cluster.example.mongodb.net/task2?retryWrites=true&w=majority
```

Important: the current code reads `process.env.MONGO_URI`, but it does not import or configure `dotenv`.

That means `.env` will not be loaded automatically unless your runtime already loads it.

You can either run Node with an environment variable set, or update the code to use `dotenv`.

Example code change:

```js
import 'dotenv/config';
```

Then install dotenv:

```bash
npm install dotenv
```

## Running the Demo

Run the script with Node:

```bash
node payment-system.js
```


## Expected Output

The script prints:

- MongoDB connection status
- Result of each payment scenario
- Idempotency retry result
- Reconciliation discrepancies
- Final audit trail for all payments
- MongoDB disconnection message

Example sections:

```text
Connecting to MongoDB...

Running Payment Scenarios...

Success: { ... }
Timeout: { ... }
Network Failure: { ... }
Provider Error: { ... }

Testing Idempotency...
Idempotent Response: { ... }

Running Reconciliation...
Found 1 discrepancy(ies)

Audit Trail Summary:
Order: ORD-001 | Key: key-success | Status: confirmed
```



## Limitations

This project is a demo and should not be used as-is in production.

Known limitations:

- The payment provider is mocked with an in-memory ledger.
- Provider state is lost when the script exits.
- The demo deletes all payment records at startup with `Payment.deleteMany({})`.
- There is no real API server or HTTP route layer.
- There is no authentication or authorization.
- There are no automated tests.
- There is no webhook/callback handler.
- Amount currency is not explicitly stored.
- Idempotency is checked before insert, but a high-concurrency production system should also handle duplicate key errors safely.
- Timeout payments do not store a provider transaction reference unless later simulated.

## Suggested Improvements

Recommended next steps:

- Add `dotenv` and remove hardcoded secrets.
- Split the code into modules:
  - `models/payment.js`
  - `providers/mock-provider.js`
  - `services/payment-service.js`
  - `services/reconciliation-service.js`
  - `demo.js`
- Add automated tests with Jest or Vitest.
- Add duplicate-key handling for concurrent idempotency requests.
- Add an Express API layer for creating and checking payments.
- Add webhook handling for provider callbacks.
- Store currency alongside `amount`.
- Store provider request and response metadata more explicitly.
- Add indexes for `orderId`, `status`, and `providerTxRef`.
- Add reconciliation scheduling with a cron job or queue worker.
- Avoid deleting all payments automatically outside demo environments.

## Summary

This project demonstrates the core ideas behind safer payment processing:

- Never blindly retry uncertain payment requests.
- Use idempotency keys to prevent duplicate charges.
- Persist payment state before calling the provider.
- Treat timeouts as unknown outcomes.
- Use reconciliation to repair internal state.
- Keep an audit trail of every important event.

These patterns are essential when building real-world payment workflows where provider responses, network reliability, and user retries cannot be fully trusted.
