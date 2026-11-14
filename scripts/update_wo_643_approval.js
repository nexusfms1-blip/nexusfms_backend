require('dotenv').config();
const { pool } = require('../config/db');

(async () => {
  try {
    await pool.query(
      'UPDATE work_orders SET manager_approval_status = ?, manager_approval_notes = ? WHERE id = ?',
      ['APPROVED', 'Please go ahead with the repair.', 643]
    );
    const [rows] = await pool.query('SELECT id, job_number, title, pipeline_stage, manager_approval_status, manager_approval_notes FROM work_orders WHERE id = 643');
    console.log('Updated WO 643:', JSON.stringify(rows[0], null, 2));
    process.exit(0);
  } catch (e) {
    console.error(e);
    process.exit(1);
  }
})();

