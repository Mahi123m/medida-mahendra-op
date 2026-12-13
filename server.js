require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const QRCode = require('qrcode');
const path = require('path');
const pool = require('./db');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;

app.set('trust proxy', 1);
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Ensure tables and default test hospital exist on fresh cloud databases
async function ensureSchema() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hospitals (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT UNIQUE NOT NULL,
        pin_code TEXT NOT NULL DEFAULT '1234',
        wallet_balance NUMERIC(10, 2) NOT NULL DEFAULT 5000.00,
        created_at TIMESTAMP DEFAULT NOW()
      );
      ALTER TABLE hospitals ADD COLUMN IF NOT EXISTS pin_code TEXT NOT NULL DEFAULT '1234';
      CREATE TABLE IF NOT EXISTS op_queue (
        id SERIAL PRIMARY KEY,
        hospital_id INT REFERENCES hospitals(id) ON DELETE CASCADE,
        token_number INT NOT NULL,
        patient_name TEXT NOT NULL,
        phone TEXT NOT NULL,
        problem_note TEXT NOT NULL,
        scheduled_time TIMESTAMP NOT NULL,
        status TEXT NOT NULL DEFAULT 'WAITING',
        called_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS wallet_ledger (
        id SERIAL PRIMARY KEY,
        hospital_id INT REFERENCES hospitals(id) ON DELETE CASCADE,
        queue_id INT REFERENCES op_queue(id) ON DELETE SET NULL,
        amount NUMERIC(10, 2) NOT NULL,
        reason TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );
      INSERT INTO hospitals (name, slug, pin_code, wallet_balance)
      VALUES ('City Care Hospital', 'city-hospital', '1234', 5000.00)
      ON CONFLICT (slug) DO NOTHING;
    `);
  } catch (err) {
    console.error('Schema check error:', err.message);
  }
}

// Generate QR code for a hospital's patient check-in page
app.get('/api/qr/:slug', async (req, res) => {
  try {
    const { slug } = req.params;
    const protocol = req.protocol;
    const host = req.get('host');
    const scanUrl = `${protocol}://${host}/scan.html?hospital=${encodeURIComponent(slug)}`;
    const qrDataUrl = await QRCode.toDataURL(scanUrl, { width: 220, margin: 1 });
    res.json({ scanUrl, qrDataUrl });
  } catch (err) {
    console.error('QR generation error:', err);
    res.status(500).json({ error: 'Failed to generate QR code' });
  }
});

// Hospital desk login with slug + PIN
app.post('/api/hospital/login', async (req, res) => {
  try {
    const { slug, pinCode } = req.body;
    if (!slug || !pinCode) {
      return res.status(400).json({ error: 'Hospital ID and PIN are required.' });
    }
    const input = slug.trim().toLowerCase();
    const result = await pool.query(
      `SELECT id, name, slug, wallet_balance
       FROM hospitals
       WHERE (LOWER(slug) = $1 OR LOWER(name) = $1) AND pin_code = $2`,
      [input, pinCode.trim()]
    );
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid Hospital ID or PIN.' });
    }
    res.json({ hospital: result.rows[0] });
  } catch (err) {
    console.error('Hospital login error:', err);
    res.status(500).json({ error: 'Login failed' });
  }
});

// Get hospital details and active queue (requires x-hospital-pin header)
app.get('/api/hospital/:slug', async (req, res) => {
  try {
    const { slug } = req.params;
    const pin = req.headers['x-hospital-pin'];
    const hospRes = await pool.query(
      'SELECT id, name, slug, pin_code, wallet_balance FROM hospitals WHERE slug = $1',
      [slug]
    );
    if (hospRes.rows.length === 0) {
      return res.status(404).json({ error: 'Hospital not found' });
    }
    const hospital = hospRes.rows[0];
    if (!pin || pin !== hospital.pin_code) {
      return res.status(401).json({ error: 'Unauthorized: invalid PIN' });
    }

    const queueRes = await pool.query(
      `SELECT id, token_number, patient_name, phone, problem_note, scheduled_time, status, called_at, created_at
       FROM op_queue
       WHERE hospital_id = $1
       ORDER BY id DESC
       LIMIT 50`,
      [hospital.id]
    );

    res.json({
      hospital: {
        id: hospital.id,
        name: hospital.name,
        slug: hospital.slug,
        wallet_balance: hospital.wallet_balance,
      },
      queue: queueRes.rows,
    });
  } catch (err) {
    console.error('Fetch hospital error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Patient scans QR and submits problem note early
app.post('/api/queue', async (req, res) => {
  try {
    const { hospitalSlug = 'city-hospital', patientName, phone, problemNote, delayMinutes = 4 } = req.body;
    if (!patientName || !phone || !problemNote) {
      return res.status(400).json({ error: 'Name, phone, and problem description are required.' });
    }

    const hospRes = await pool.query('SELECT id, name FROM hospitals WHERE slug = $1', [hospitalSlug]);
    if (hospRes.rows.length === 0) {
      return res.status(404).json({ error: 'Hospital not found' });
    }
    const hospital = hospRes.rows[0];

    const tokenRes = await pool.query(
      `SELECT COALESCE(MAX(token_number), 0) + 1 AS next_token
       FROM op_queue
       WHERE hospital_id = $1 AND created_at::date = CURRENT_DATE`,
      [hospital.id]
    );
    const nextToken = tokenRes.rows[0].next_token;

    const safeMinutes = Math.max(1, Math.min(120, Number(delayMinutes) || 4));
    const insertRes = await pool.query(
      `INSERT INTO op_queue (hospital_id, token_number, patient_name, phone, problem_note, scheduled_time, status)
       VALUES ($1, $2, $3, $4, $5, NOW() + ($6 * INTERVAL '1 minute'), 'WAITING')
       RETURNING *`,
      [hospital.id, nextToken, patientName.trim(), phone.trim(), problemNote.trim(), safeMinutes]
    );

    const ticket = insertRes.rows[0];
    io.emit('queue_updated', { hospitalSlug });
    res.status(201).json({ ticket, hospitalName: hospital.name });
  } catch (err) {
    console.error('Create queue error:', err);
    res.status(500).json({ error: 'Failed to register patient' });
  }
});

// Get single ticket status for patient live view
app.get('/api/ticket/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `SELECT q.*, h.name AS hospital_name, h.slug AS hospital_slug
       FROM op_queue q
       JOIN hospitals h ON h.id = q.hospital_id
       WHERE q.id = $1`,
      [id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Ticket not found' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Ticket fetch error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Hospital clicks "Call Patient" before scheduled_time expires
app.post('/api/queue/:id/call', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `UPDATE op_queue
       SET status = 'CALLED', called_at = NOW()
       WHERE id = $1 AND status IN ('WAITING', 'ALERT_3MIN')
       RETURNING *`,
      [id]
    );
    if (result.rows.length === 0) {
      return res.status(400).json({ error: 'Patient already called or penalized.' });
    }
    io.emit('queue_updated', {});
    res.json({ ticket: result.rows[0] });
  } catch (err) {
    console.error('Call patient error:', err);
    res.status(500).json({ error: 'Failed to call patient' });
  }
});

// Hospital marks consultation completed
app.post('/api/queue/:id/complete', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `UPDATE op_queue
       SET status = 'COMPLETED'
       WHERE id = $1 AND status = 'CALLED'
       RETURNING *`,
      [id]
    );
    io.emit('queue_updated', {});
    res.json({ ticket: result.rows[0] || null });
  } catch (err) {
    console.error('Complete error:', err);
    res.status(500).json({ error: 'Failed to complete' });
  }
});

// Admin: Create a new hospital with prepaid wallet & desk PIN
app.post('/api/admin/hospitals', async (req, res) => {
  const client = await pool.connect();
  try {
    const { name, slug, pinCode = '1234', walletBalance = 5000 } = req.body;
    if (!name || !slug) {
      return res.status(400).json({ error: 'Hospital name and slug are required.' });
    }
    const cleanSlug = slug.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-');
    const cleanPin = (pinCode || '1234').trim();
    const initialBal = Math.max(0, Number(walletBalance) || 0);

    await client.query('BEGIN');
    const hospRes = await client.query(
      `INSERT INTO hospitals (name, slug, pin_code, wallet_balance)
       VALUES ($1, $2, $3, $4)
       RETURNING id, name, slug, pin_code, wallet_balance, created_at`,
      [name.trim(), cleanSlug, cleanPin, initialBal]
    );
    const hospital = hospRes.rows[0];

    if (initialBal > 0) {
      await client.query(
        `INSERT INTO wallet_ledger (hospital_id, amount, reason)
         VALUES ($1, $2, 'INITIAL_TOPUP')`,
        [hospital.id, initialBal]
      );
    }
    await client.query('COMMIT');

    io.emit('queue_updated', {});
    res.status(201).json({ hospital });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      return res.status(409).json({ error: 'A hospital with that slug already exists.' });
    }
    console.error('Create hospital error:', err);
    res.status(500).json({ error: 'Failed to create hospital' });
  } finally {
    client.release();
  }
});

// Admin: Top up a hospital's prepaid wallet
app.post('/api/admin/hospitals/:id/topup', async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const amount = Number(req.body.amount);
    if (!amount || amount <= 0) {
      return res.status(400).json({ error: 'Valid positive amount is required.' });
    }

    await client.query('BEGIN');
    const updRes = await client.query(
      `UPDATE hospitals SET wallet_balance = wallet_balance + $1 WHERE id = $2 RETURNING *`,
      [amount, id]
    );
    if (updRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Hospital not found' });
    }
    await client.query(
      `INSERT INTO wallet_ledger (hospital_id, amount, reason) VALUES ($1, $2, 'WALLET_TOPUP')`,
      [id, amount]
    );
    await client.query('COMMIT');

    io.emit('queue_updated', {});
    res.json({ hospital: updRes.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Topup error:', err);
    res.status(500).json({ error: 'Failed to top up wallet' });
  } finally {
    client.release();
  }
});

// Startup Admin Dashboard: hospitals + Rs. 100 SLA penalty ledger
app.get('/api/admin/overview', async (req, res) => {
  try {
    const hospitalsRes = await pool.query(
      'SELECT id, name, slug, pin_code, wallet_balance, created_at FROM hospitals ORDER BY id ASC'
    );
    const ledgerRes = await pool.query(
      `SELECT l.id, l.amount, l.reason, l.created_at,
              h.name AS hospital_name,
              q.token_number, q.patient_name, q.problem_note
       FROM wallet_ledger l
       JOIN hospitals h ON h.id = l.hospital_id
       LEFT JOIN op_queue q ON q.id = l.queue_id
       ORDER BY l.id DESC
       LIMIT 50`
    );
    const totalPenaltiesRes = await pool.query(
      `SELECT COALESCE(SUM(ABS(amount)), 0) AS total_collected, COUNT(*) AS penalty_count
       FROM wallet_ledger
       WHERE reason = 'MISSED_3MIN_SLA'`
    );

    res.json({
      hospitals: hospitalsRes.rows,
      ledger: ledgerRes.rows,
      summary: totalPenaltiesRes.rows[0],
    });
  } catch (err) {
    console.error('Admin overview error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Background SLA Worker: runs every 10 seconds
async function runSlaWorker() {
  try {
    // 1. Trigger 3-minute pre-call alert
    const alertRes = await pool.query(
      `UPDATE op_queue
       SET status = 'ALERT_3MIN'
       WHERE status = 'WAITING'
         AND scheduled_time - NOW() <= INTERVAL '3 minutes'
         AND scheduled_time > NOW()
       RETURNING *`
    );

    if (alertRes.rows.length > 0) {
      io.emit('three_min_alert', alertRes.rows);
      io.emit('queue_updated', {});
    }

    // 2. Deduct Rs. 100 if scheduled_time passed without calling patient
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const overdueRes = await client.query(
        `SELECT id, hospital_id, token_number, patient_name
         FROM op_queue
         WHERE status IN ('WAITING', 'ALERT_3MIN')
           AND NOW() > scheduled_time
         FOR UPDATE SKIP LOCKED`
      );

      for (const row of overdueRes.rows) {
        await client.query(`UPDATE op_queue SET status = 'PENALIZED' WHERE id = $1`, [row.id]);
        await client.query(
          `UPDATE hospitals SET wallet_balance = wallet_balance - 100 WHERE id = $1`,
          [row.hospital_id]
        );
        await client.query(
          `INSERT INTO wallet_ledger (hospital_id, queue_id, amount, reason)
           VALUES ($1, $2, -100, 'MISSED_3MIN_SLA')`,
          [row.hospital_id, row.id]
        );
      }

      await client.query('COMMIT');

      if (overdueRes.rows.length > 0) {
        io.emit('penalty_deducted', overdueRes.rows);
        io.emit('queue_updated', {});
      }
    } catch (txErr) {
      await client.query('ROLLBACK');
      console.error('Penalty transaction error:', txErr);
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('SLA worker error:', err);
  }
}

setInterval(runSlaWorker, 10000);

io.on('connection', (socket) => {
  console.log('Client connected:', socket.id);
});

ensureSchema().then(() => {
  server.listen(PORT, () => {
    console.log(`OP Queue Server running on http://localhost:${PORT}`);
    console.log(`Hospital Desk: http://localhost:${PORT}/hospital.html`);
    console.log(`Patient Scan:  http://localhost:${PORT}/scan.html?hospital=city-hospital`);
    console.log(`Admin Panel:   http://localhost:${PORT}/admin.html`);
  });
});
