const { pool } = require('../config/db');

/**
 * Sync work_orders.part_order_status & part_order_item based on active parts_orders rows.
 * If any order for the job is still 'Item Ordered', keep 'Item Ordered' highlighted.
 */
const syncWorkOrderPartStatus = async (workOrderId) => {
  const [rows] = await pool.query(
    `SELECT item_name, status FROM parts_orders WHERE work_order_id = ? ORDER BY id DESC`,
    [workOrderId]
  );
  if (rows.length === 0) return;

  const pendingOrder = rows.find((r) => r.status === 'Item Ordered');
  if (pendingOrder) {
    await pool.query(
      `UPDATE work_orders SET part_order_status = 'Item Ordered', part_order_item = ? WHERE id = ?`,
      [pendingOrder.item_name, workOrderId]
    );
  } else {
    await pool.query(
      `UPDATE work_orders SET part_order_status = 'Item Delivered', part_order_item = ? WHERE id = ?`,
      [rows[0].item_name, workOrderId]
    );
  }
};

// @desc    Get all parts orders (joined with work_orders job reference)
// @route   GET /api/v1/parts-orders
// @access  Private (OFFICE_ADMIN, OFFICE_TEAM)
const getPartsOrders = async (req, res, next) => {
  try {
    const [rows] = await pool.query(`
      SELECT
        po.*,
        w.job_number,
        w.title AS job_title,
        w.property_address,
        w.pipeline_stage,
        u.full_name AS ordered_by_name
      FROM parts_orders po
      INNER JOIN work_orders w ON po.work_order_id = w.id
      LEFT JOIN users u ON po.created_by = u.id
      ORDER BY po.created_at DESC, po.id DESC
    `);

    const formatted = rows.map((r) => ({
      id: r.id,
      workOrderId: r.work_order_id,
      jobNumber: r.job_number || `JOB-${r.work_order_id}`,
      jobTitle: r.job_title || '',
      propertyAddress: r.property_address || '',
      pipelineStage: r.pipeline_stage || '',
      itemName: r.item_name,
      dateOrdered: r.date_ordered ? String(r.date_ordered).slice(0, 10) : '',
      expectedDeliveryDate: r.expected_delivery_date ? String(r.expected_delivery_date).slice(0, 10) : '',
      price: r.price !== null && r.price !== undefined ? parseFloat(r.price) : 0,
      status: r.status || 'Item Ordered',
      orderedByName: r.ordered_by_name || null,
      createdAt: r.created_at,
    }));

    res.status(200).json({ success: true, data: formatted });
  } catch (err) {
    next(err);
  }
};

// @desc    Create a new parts order & highlight linked job as 'Item Ordered'
// @route   POST /api/v1/parts-orders
// @access  Private (OFFICE_ADMIN, OFFICE_TEAM)
const createPartsOrder = async (req, res, next) => {
  try {
    const {
      workOrderId,
      work_order_id,
      itemName,
      item_name,
      dateOrdered,
      date_ordered,
      expectedDeliveryDate,
      expected_delivery_date,
      price,
    } = req.body;

    const woId = parseInt(workOrderId || work_order_id, 10);
    const cleanItem = (itemName || item_name || '').trim();
    const cleanDateOrdered = (dateOrdered || date_ordered || '').trim();
    const cleanExpectedDate = (expectedDeliveryDate || expected_delivery_date || '').trim();
    const numericPrice = price !== undefined && price !== null && price !== '' ? parseFloat(price) : NaN;

    if (!woId || !cleanItem || !cleanDateOrdered || !cleanExpectedDate || Number.isNaN(numericPrice) || numericPrice < 0) {
      return res.status(400).json({
        success: false,
        message: 'All fields are mandatory: Item Name, Job Reference, Date Ordered, Expected Delivery Date, and valid Price.',
      });
    }

    const [jobRows] = await pool.query(
      'SELECT id, job_number, title, property_address, pipeline_stage FROM work_orders WHERE id = ?',
      [woId]
    );
    if (jobRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: `Work order not found with ID ${woId}`,
      });
    }

    // Duplicate Order Prevention: Block creating another active 'Item Ordered' entry
    // for the same work order & same item name (case-insensitive).
    const [duplicateRows] = await pool.query(
      `SELECT id, item_name, date_ordered, status
       FROM parts_orders
       WHERE work_order_id = ?
         AND LOWER(TRIM(item_name)) = LOWER(?)
         AND status = 'Item Ordered'
       LIMIT 1`,
      [woId, cleanItem]
    );
    if (duplicateRows.length > 0) {
      return res.status(409).json({
        success: false,
        duplicate: true,
        existingOrderId: duplicateRows[0].id,
        message: `Duplicate Order Prevented: "${cleanItem}" is already marked as Item Ordered for Job #${jobRows[0].job_number || woId}.`,
      });
    }

    const [result] = await pool.query(
      `INSERT INTO parts_orders (work_order_id, item_name, date_ordered, expected_delivery_date, price, status, created_by)
       VALUES (?, ?, ?, ?, ?, 'Item Ordered', ?)`,
      [woId, cleanItem, cleanDateOrdered, cleanExpectedDate, numericPrice, req.user?.id || null]
    );

    await syncWorkOrderPartStatus(woId);

    const job = jobRows[0];
    res.status(201).json({
      success: true,
      message: 'Parts order created and job highlighted as Item Ordered.',
      data: {
        id: result.insertId,
        workOrderId: woId,
        jobNumber: job.job_number || `JOB-${woId}`,
        jobTitle: job.title || '',
        propertyAddress: job.property_address || '',
        pipelineStage: job.pipeline_stage || '',
        itemName: cleanItem,
        dateOrdered: cleanDateOrdered,
        expectedDeliveryDate: cleanExpectedDate,
        price: numericPrice,
        status: 'Item Ordered',
        orderedByName: req.user?.full_name || req.user?.name || null,
        createdAt: new Date().toISOString(),
      },
    });
  } catch (err) {
    next(err);
  }
};

// @desc    Update parts order status ('Item Ordered' <-> 'Item Delivered')
// @route   PUT /api/v1/parts-orders/:id/status
// @access  Private (OFFICE_ADMIN, OFFICE_TEAM)
const updatePartsOrderStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const allowed = ['Item Ordered', 'Item Delivered'];

    if (!allowed.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Must be one of: ${allowed.join(', ')}`,
      });
    }

    const [existing] = await pool.query('SELECT id, work_order_id FROM parts_orders WHERE id = ?', [id]);
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: `Parts order not found with ID ${id}`,
      });
    }

    await pool.query('UPDATE parts_orders SET status = ? WHERE id = ?', [status, id]);
    await syncWorkOrderPartStatus(existing[0].work_order_id);

    res.status(200).json({
      success: true,
      message: `Parts order updated to ${status}.`,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getPartsOrders,
  createPartsOrder,
  updatePartsOrderStatus,
};
