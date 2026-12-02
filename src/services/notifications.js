const { query } = require('../db');
const { sendToUser } = require('./fcm');

async function notify({
  userId,
  actorId=null,
  type,
  title,
  body,
  targetType=null,
  targetId=null,
  data={}
}) {
  const { v4: uuidv4 } = require('uuid');
  const result = await query(
    `INSERT INTO notifications
     (id,recipient_id,actor_id,type,title,body,target_type,target_id,data)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING *`,
    [
      uuidv4(),
      userId,
      actorId,
      type,
      title,
      body,
      targetType,
      targetId,
      data
    ]
  );

  // [PHASE2] respect "Turn off" choices (system alerts are never muted)
  let muted = false;
  if (!String(type || '').startsWith('SYSTEM')) {
    try {
      const m = await query('SELECT 1 FROM notification_mutes WHERE user_id=$1 AND type=$2 LIMIT 1', [userId, type]);
      muted = m.rows.length > 0;
    } catch (e) { /* table not created yet */ }
  }

  if (!muted) {
    try {
      await sendToUser(userId,{title,body},{
        type,
        target_type:targetType || '',
        target_id:targetId || '',
        notification_id:result.rows[0] ? result.rows[0].id : '',
        recipient_id:userId,
        ...data
      });
    } catch (err) {
      console.error('[FCM]',err.message);
    }
  }

  return result.rows[0];
}

module.exports = { notify };
