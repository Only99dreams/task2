// payment-system.js
import mongoose from 'mongoose';

// ==========================================
// 1. SCHEMA & MODELS
// ==========================================
const paymentSchema = new mongoose.Schema({
  orderId: { type: String, required: true },
  idempotencyKey: { type: String, required: true, unique: true },
  amount: { type: Number, required: true },
  status: { 
    type: String, 
    enum: ['pending', 'confirmed', 'failed', 'refunded'], 
    default: 'pending' 
  },
  providerTxRef: { type: String, default: null },
  eventLog: [{
    event: { type: String, required: true },
    timestamp: { type: Date, default: Date.now },
    details: mongoose.Schema.Types.Mixed
  }],
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
}, { timestamps: true });

const Payment = mongoose.model('Payment', paymentSchema);

// ==========================================
// 2. MOCK PROVIDER
// ==========================================
class MockProvider {
  constructor() {
    // Simulates the provider's internal transaction ledger
    this.ledger = new Map();
  }

  async charge({ idempotencyKey, amount, simulate }) {
    const ref = `prov_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    // Simulate failure modes
    if (simulate === 'network') {
      throw new Error('NETWORK_FAILURE: ENETUNREACH');
    }
    if (simulate === 'timeout') {
      // Simulate a hanging request > our client timeout
      await new Promise(r => setTimeout(r, 5000));
      throw new Error('REQUEST_TIMED_OUT');
    }
    if (simulate === 'provider_error') {
      return { status: 'failed', ref, error: 'PROVIDER_DECLINED: Insufficient funds' };
    }

    // Success path
    this.ledger.set(ref, {
      status: 'success',
      amount,
      idempotencyKey,
      settledAt: new Date().toISOString()
    });
    return { status: 'success', ref };
  }
}

// ==========================================
// 3. PAYMENT PROCESSOR (Idempotent + Fault Tolerant)
// ==========================================
async function initiatePayment(provider, input) {
  const { orderId, idempotencyKey, amount, simulate, clientTimeoutMs = 2000 } = input;

  // 1. STRICT IDEMPOTENCY CHECK
  const existing = await Payment.findOne({ idempotencyKey });
  if (existing) {
    return {
      idempotencyKey,
      status: existing.status,
      providerTxRef: existing.providerTxRef,
      isRetry: true,
      message: existing.status === 'pending' 
        ? 'Request previously timed out. Reconciliation recommended.'
        : 'Already processed.'
    };
  }

  // 2. PERSIST INITIAL STATE
  const payment = new Payment({ orderId, idempotencyKey, amount, status: 'pending' });
  payment.eventLog.push({ event: 'initiated', details: { simulate, requestedAt: new Date().toISOString() } });
  await payment.save();

  // 3. CALL PROVIDER WITH TIMEOUT BOUNDARY
  let providerRes;
  try {
    providerRes = await Promise.race([
      provider.charge({ idempotencyKey, amount, simulate }),
      new Promise((_, reject) => 
        setTimeout(() => reject(new Error('CLIENT_TIMEOUT')), clientTimeoutMs)
      )
    ]);
  } catch (err) {
    // DISTINCT FAILURE HANDLING
    if (err.message === 'CLIENT_TIMEOUT' || err.message === 'REQUEST_TIMED_OUT') {
      // Provider timeout: keep pending. Do NOT retry automatically to prevent double-charging.
      payment.status = 'pending';
      payment.eventLog.push({ event: 'failed', details: { reason: 'provider_timeout', recoverable: true, retryAdvice: 'await_reconciliation' } });
    } else if (err.message.includes('NETWORK_FAILURE')) {
      // Network failure: fail immediately. Usually requires user intervention.
      payment.status = 'failed';
      payment.eventLog.push({ event: 'failed', details: { reason: 'network_failure', recoverable: false } });
    } else {
      payment.status = 'failed';
      payment.eventLog.push({ event: 'failed', details: { reason: 'unknown_error', error: err.message } });
    }
    await payment.save();
    return { idempotencyKey, status: payment.status, providerTxRef: null, isRetry: false };
  }

  // 4. HANDLE PROVIDER RESPONSE
  if (providerRes.status === 'success') {
    payment.status = 'confirmed';
    payment.providerTxRef = providerRes.ref;
    payment.eventLog.push({ event: 'confirmed', details: { providerTxRef: providerRes.ref, settledAt: new Date().toISOString() } });
  } else {
    payment.status = 'failed';
    payment.eventLog.push({ event: 'failed', details: { reason: providerRes.error } });
  }

  await payment.save();
  return { idempotencyKey, status: payment.status, providerTxRef: payment.providerTxRef, isRetry: false };
}

// ==========================================
// 4. RECONCILIATION ENGINE
// ==========================================
async function reconcile(provider, Payment) {
  const internalPayments = await Payment.find({ providerTxRef: { $ne: null } });
  const discrepancies = [];

  for (const payment of internalPayments) {
    const providerTx = provider.ledger.get(payment.providerTxRef);
    const provStatus = providerTx ? providerTx.status : 'not_found';

    // Case A: We think it's pending, but provider succeeded (async callback delay)
    if (payment.status === 'pending' && provStatus === 'success') {
      discrepancies.push({
        type: 'LATE_CONFIRMATION',
        idempotencyKey: payment.idempotencyKey,
        internalStatus: payment.status,
        providerStatus: provStatus
      });
      // Safe auto-resolution
      payment.status = 'confirmed';
      payment.eventLog.push({ event: 'confirmed', details: { resolvedBy: 'reconciliation', resolvedAt: new Date().toISOString() } });
      await payment.save();
    }

    // Case B: We think it's confirmed, but provider shows failure/missing (data inconsistency)
    else if (payment.status === 'confirmed' && provStatus !== 'success') {
      discrepancies.push({
        type: 'OVERCHARGE_RISK_OR_DATA_MISMATCH',
        idempotencyKey: payment.idempotencyKey,
        internalStatus: payment.status,
        providerStatus: provStatus,
        actionRequired: 'REFUND_OR_FLAG_FOR_REVIEW'
      });
    }
  }

  // Check for orphan provider transactions (provider processed, but we never logged it)
  for (const [ref, tx] of provider.ledger.entries()) {
    const exists = await Payment.exists({ providerTxRef: ref });
    if (!exists) {
      discrepancies.push({
        type: 'ORPHAN_PROVIDER_TRANSACTION',
        providerTxRef: ref,
        providerStatus: tx.status,
        actionRequired: 'INVESTIGATE_IDEMPOTENCY_KEY'
      });
    }
  }

  return discrepancies;
}

// ==========================================
// 5. TEST / DEMO RUNNER
// ==========================================
async function runDemo() {
  const MONGO_URI = process.env.MONGO_URI || 'mongodb+srv://socialgenie8_db_user:hRAxqf6yR3Xu75Id@cluster0.hhbwog5.mongodb.net/task2?retryWrites=true&w=majority&tls=true&tlsAllowInvalidCertificates=false';
  
  console.log('🔗 Connecting to MongoDB...');
  await mongoose.connect(MONGO_URI);
  await Payment.deleteMany({}); // Clean slate for demo

  const provider = new MockProvider();

  console.log('\n🧪 Running Payment Scenarios...\n');

  // 1. SUCCESS
  const successRes = await initiatePayment(provider, {
    orderId: 'ORD-001', idempotencyKey: 'key-success', amount: 5000, simulate: 'success'
  });
  console.log('✅ Success:', successRes);

  // 2. PROVIDER TIMEOUT (leaves pending)
  const timeoutRes = await initiatePayment(provider, {
    orderId: 'ORD-002', idempotencyKey: 'key-timeout', amount: 7500, simulate: 'timeout'
  });
  console.log('⏳ Timeout:', timeoutRes);

  // 3. NETWORK FAILURE
  const networkRes = await initiatePayment(provider, {
    orderId: 'ORD-003', idempotencyKey: 'key-network', amount: 3000, simulate: 'network'
  });
  console.log('🌐 Network Failure:', networkRes);

  // 4. PROVIDER ERROR
  const errorRes = await initiatePayment(provider, {
    orderId: 'ORD-004', idempotencyKey: 'key-error', amount: 1200, simulate: 'provider_error'
  });
  console.log('❌ Provider Error:', errorRes);

  // 5. IDEMPOTENCY TEST (Retry same key)
  console.log('\n🔁 Testing Idempotency (Retrying key-timeout)...');
  const retryRes = await initiatePayment(provider, {
    orderId: 'ORD-002', idempotencyKey: 'key-timeout', amount: 7500, simulate: 'success'
  });
  console.log('🛡️ Idempotent Response:', retryRes);

  // Simulate provider eventually succeeding on the timed-out request
  provider.ledger.set('prov_simulated_success', { status: 'success', amount: 7500, idempotencyKey: 'key-timeout' });
  // Update the pending payment to point to this simulated ref for reconciliation demo
  const pendingPayment = await Payment.findOne({ idempotencyKey: 'key-timeout' });
  if (pendingPayment) {
    pendingPayment.providerTxRef = 'prov_simulated_success';
    await pendingPayment.save();
  }

  // 6. RECONCILIATION
  console.log('\n🔍 Running Reconciliation...');
  const discrepancies = await reconcile(provider, Payment);
  if (discrepancies.length === 0) {
    console.log('✅ All systems in sync.');
  } else {
    console.log(`⚠️ Found ${discrepancies.length} discrepancy(ies):`);
    discrepancies.forEach((d, i) => console.log(`  ${i + 1}. [${d.type}]`, JSON.stringify(d, null, 2)));
  }

  // 7. AUDIT TRAIL PRINT
  console.log('\n📜 Audit Trail Summary:');
  const allPayments = await Payment.find().sort({ createdAt: 1 });
  for (const p of allPayments) {
    console.log(`\n📦 Order: ${p.orderId} | Key: ${p.idempotencyKey} | Status: ${p.status}`);
    p.eventLog.forEach(e => console.log(`   📝 [${e.event}] ${new Date(e.timestamp).toISOString()} -> ${JSON.stringify(e.details)}`));
  }

  await mongoose.disconnect();
  console.log('\n🏁 Demo complete. Database disconnected.');
}

runDemo().catch(err => {
  console.error('💥 Demo failed:', err);
  process.exit(1);
});