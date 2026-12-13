// Shared by the booking screen and the Render correction API.
(function (root, makeSchedule) {
  if (typeof module === 'object' && module.exports) module.exports = makeSchedule(require('./booking-correction'));
  else root.TherapistSchedule = makeSchedule(root.BookingCorrection);
})(globalThis, function (booking) {
  'use strict';
  const roster = [
    {id:'T_GUO', name:'郭老師', specialty:'整復推拿', exp:'', avatar:'郭', role:'boss'},
    {id:'T_HON', name:'洪老師', specialty:'整復推拿', exp:'', avatar:'洪', role:'boss'},
    {id:'T043', name:'43號', specialty:'整復推拿', exp:'', avatar:'43', role:'staff'},
    {id:'T031', name:'31號', specialty:'整復推拿', exp:'', avatar:'31', role:'staff'},
    {id:'T026', name:'26號', specialty:'整復推拿', exp:'', avatar:'26', role:'staff'},
    {id:'T007', name:'7號', specialty:'整復推拿', exp:'', avatar:'7', role:'staff'}
  ];
  // 115年5月排班表（2026年5月）
  // 班別：17=09:30-14:00, 18=19:00-22:00, △=休假
  const SCHEDULE_2026_05 = {
    'T043': {
      1:'18',2:'OFF',3:'17',4:'17',5:'OFF',6:'18',7:'18',8:'OFF',9:'OFF',
      10:'18',11:'OFF',12:'17',13:'18',14:'OFF',15:'17',16:'17',17:'OFF',
      18:'OFF',19:'17',20:'18',21:'OFF',22:'OFF',23:'17',24:'OFF',
      25:'18',26:'18',27:'OFF',28:'OFF',29:'18',30:'17',31:'OFF'
    },
    'T031': {
      1:'10-22',2:'13-20',3:'OFF',4:'10-16',5:'10-19',6:'10-16',7:'10-19',
      8:'10-26',9:'10-20',10:'10-20',11:'10-18',12:'10-16',13:'10-17',
      14:'10-16',15:'10-17',16:'10-20',17:'10-18',18:'10-16',19:'10-17',
      20:'OFF',21:'10-17',22:'10-16',23:'10-20',24:'13-18',25:'10-16',
      26:'10-17',27:'10-17',28:'10-17',29:'10-17',30:'10-20',31:'10-18'
    },
    'T026': {
      1:'14-21',2:'14-21',3:'14-21',4:'14-21',5:'14-21',6:'14-21',7:'14-21',
      8:'14-21',9:'14-21',10:'14-21',11:'14-21',12:'14-21',13:'14-21',
      14:'14-21',15:'14-21',16:'14-21',17:'14-21',18:'14-21',19:'14-21',
      20:'14-21',21:'14-21',22:'14-21',23:'14-21',24:'14-21',25:'14-21',
      26:'14-21',27:'14-21',28:'14-21',29:'14-21',30:'14-21',31:'14-21'
    },
    'T_GUO': {},
    'T_HON': {}
  };

  const SCHEDULE_2026_07 = {
    'T_GUO': {
      1:'7-23',2:'7-23',3:'7-23',4:'7-23',5:'7-23',6:'7-23',7:'7-23',8:'7-23',
      9:'7-23',10:'7-23',11:'7-23',12:'7-23',13:'7-23',14:'7-23',15:'7-23',16:'7-23',
      17:'7-23',18:'7-23',19:'7-23',20:'7-23',21:'7-23',22:'7-23',23:'7-23',24:'7-23',
      25:'7-23',26:'7-23',27:'7-23',28:'7-23',29:'7-23',30:'7-23',31:'7-23'
    },
    'T_HON': {
      1:'20-22',2:'20-22',3:'20-22',4:'全',5:'全',
      6:'10-18',7:'10-18',8:'10-18',9:'10-18',10:'10-18',11:'全',
      12:'20-22',13:'20-22',14:'20-22',15:'20-22',16:'20-22',
      17:'全',18:'全',19:'10-18',20:'10-18',21:'10-18',22:'10-18',23:'10-18',24:'全',
      25:'20-22',26:'20-22',27:'20-22',28:'20-22',29:'20-22',30:'20-22',31:'20-22'
    },
    'T031': {
      1:'10-19',2:'10-19',3:'10-11',4:'10-19',5:'10-19',6:'10-19',7:'10-19',
      8:'10-19',9:'10-19',10:'10-19',11:'10-19',12:'10-19',13:'OFF',
      14:'10-19',15:'10-19',16:'10-19',17:'10-19',18:'10-19',19:'OFF',
      20:'10-19',21:'10-19',22:'10-19',23:'10-19',24:'10-19',25:'10-19',
      26:'10-19',27:'OFF',28:'10-19',29:'10-19',30:'10-19',31:'10-19'
    },
    'T026': {
      1:'14-18',2:'14-18',3:'14-18',4:'14-18',5:'14-18',6:'14-18',7:'14-18',
      8:'14-18',9:'14-18',10:'OFF',11:'OFF',12:'OFF',13:'14-18',14:'14-18',
      15:'14-18',16:'OFF',17:'14-18',18:'14-18',19:'14-18',20:'14-18',21:'14-18',
      22:'14-18',23:'14-18',24:'14-18',25:'14-18',26:'14-18',27:'14-18',
      28:'14-18',29:'14-18',30:'14-18',31:'14-18'
    },
    'T007': {
      1:'14-18',2:'14-18',3:'14-18',4:'OFF',5:'OFF',6:'14-18',7:'14-18',
      8:'14-18',9:'14-18',10:'14-18',11:'OFF',12:'OFF',13:'14-18',14:'14-18',
      15:'14-18',16:'14-18',17:'14-18',18:'OFF',19:'OFF',20:'14-18',21:'14-18',
      22:'14-18',23:'14-18',24:'14-18',25:'OFF',26:'OFF',27:'14-18',28:'14-18',
      29:'14-18',30:'14-18',31:'14-18'
    },
    'T043': {
      1:'18',2:'OFF',3:'16',4:'18',5:'OFF',6:'18',7:'17',8:'18',
      9:'18',10:'18',11:'OFF',12:'18',13:'OFF',14:'OFF',15:'OFF',16:'OFF',
      17:'OFF',18:'16',19:'18',20:'OFF',21:'OFF',22:'18',23:'18',
      24:'OFF',25:'OFF',26:'OFF',27:'OFF',28:'18',29:'16',30:'18',31:'OFF'
    }
  };

  // 115年10月紙本班表（2026年10月）
  const SCHEDULE_2026_10 = {
    'T_GUO': {
      1:'12-22',2:'18-22',3:'12-22',4:'12-22',5:'12-22',6:'12-22',7:'12-22',8:'12-22',
      9:'18-22',10:'12-22',11:'12-22',12:'12-22',13:'12-22',14:'12-22',15:'12-22',16:'18-22',
      17:'12-22',18:'12-22',19:'12-22',20:'12-22',21:'12-22',22:'12-22',23:'18-22',24:'12-22',
      25:'12-22',26:'12-22',27:'12-22',28:'12-22',29:'12-22',30:'18-22',31:'12-22'
    },
    'T_HON': {
      1:'全',2:'全',3:'全',4:'全',5:'16:30-22:00',6:'16:30-22:00',7:'16:30-22:00',8:'16:30-22:00',9:'16:30-22:00',
      10:'全',11:'全',12:'10-18',13:'10-18',14:'10-18',15:'10-18',16:'10-18',17:'全',18:'全',
      19:'20:30-22:00',20:'20:30-22:00',21:'20:30-22:00',22:'20:30-22:00',23:'20:30-22:00',24:'全',25:'全',
      26:'10-18',27:'10-18',28:'10-18',29:'10-18',30:'10-18',31:'全'
    },
    'T031': {
      1:'10-19',2:'10-19',3:'10-19',4:'10-19',5:'10-19',6:'10-19',7:'OFF',8:'10-19',
      9:'10-19',10:'10-19',11:'10-19',12:'10-19',13:'10-19',14:'OFF',15:'10-19',16:'10-19',
      17:'10-19',18:'10-19',19:'10-19',20:'10-19',21:'OFF',22:'10-19',23:'10-19',24:'10-19',
      25:'10-19',26:'10-19',27:'10-19',28:'OFF',29:'10-19',30:'10-19',31:'10-19'
    },
    'T026': {
      1:'12-20',2:'12-20',3:'12-20',4:'OFF',5:'12-20',6:'12-20',7:'12-20',8:'12-20',
      9:'12-20',10:'12-20',11:'OFF',12:'12-20',13:'12-20',14:'12-20',15:'12-20',16:'12-20',
      17:'12-20',18:'OFF',19:'12-20',20:'12-20',21:'12-20',22:'12-20',23:'12-20',24:'12-20',
      25:'OFF',26:'12-20',27:'12-20',28:'12-20',29:'12-20',30:'12-20',31:'12-20'
    },
    'T043': {
      1:'OFF',2:'OFF',3:'18-22',4:'OFF',5:'OFF',6:'OFF',7:'17-22',8:'OFF',9:'OFF',10:'18-22',
      11:'18-22',12:'17-22',13:'17-22',14:'OFF',15:'18-22',16:'OFF',17:'OFF',18:'18-22',
      19:'OFF',20:'17-22',21:'18-22',22:'OFF',23:'OFF',24:'18-22',25:'OFF',26:'OFF',
      27:'17-22',28:'17-22',29:'17-22',30:'18-22',31:'18-22'
    },
    'T007': {}
  };

  function parseShiftClock(value,allow24=false){
    const match=String(value||'').trim().match(/^(\d{1,2})(?::(\d{2}))?$/);
    if(!match)return null;
    const hour=Number(match[1]),minute=Number(match[2]||0);
    if(minute<0||minute>59||hour<0||hour>24||(hour===24&&(!allow24||minute!==0)))return null;
    return hour*60+minute;
  }
  function formatShiftClock(minutes){
    if(minutes===1440)return '24:00';
    return String(Math.floor(minutes/60)).padStart(2,'0')+':'+String(minutes%60).padStart(2,'0');
  }
  function parseShiftRange(value){
    const match=String(value||'').trim().match(/^(\d{1,2}(?::\d{2})?)-(\d{1,2}(?::\d{2})?)$/);
    if(!match)return null;
    const start=parseShiftClock(match[1],false),end=parseShiftClock(match[2],true);
    return start!==null&&end!==null&&start<end?{start,end,label:formatShiftClock(start)+'–'+formatShiftClock(end)}:null;
  }
  function builtInMonth(year,month){
    return year===2026&&month===5?SCHEDULE_2026_05:year===2026&&month===7?SCHEDULE_2026_07:year===2026&&month===10?SCHEDULE_2026_10:null;
  }
  async function readMonth(dateKey, readDoc){
    const [year,month] = dateKey.split('-').map(Number);
    let saved = await readDoc('month_'+year+'_'+month);
    if (!saved && year === 2026) saved = await readDoc('month_'+month);
    const defaults = builtInMonth(year,month) || {};
    return Object.fromEntries(roster.map(({id}) => [id,{...defaults[id],...saved?.[id]}]));
  }
  function onShift(value,start,end){
    const range = {'17':{start:570,end:840},'18':{start:1140,end:1320},'全':{start:0,end:1440}}[value] || parseShiftRange(value);
    return !!range && range.start <= start && end <= range.end;
  }
  const customerOpen = 10 * 60, customerClose = 22 * 60;
  function fitsCustomerHours(time, duration) {
    const start = parseShiftClock(time);
    return start !== null && start >= customerOpen && start <= customerClose &&
      Number.isInteger(Number(duration)) && duration > 0 && duration <= 1440;
  }
  function fullyWithinHours(time, duration) {
    return fitsCustomerHours(time, duration) && parseShiftClock(time) + Number(duration) <= customerClose;
  }
  // Closing shifts may finish a booking that starts by the last intake.
  // An earlier shift still has to cover the complete service.
  function onCustomerShift(value, start, end) {
    return start >= customerOpen && start <= customerClose && end > start &&
      onShift(value, start, Math.min(end, customerClose));
  }
  const dayMs = 86400000;
  const taipeiOffset = 8 * 3600000;
  // Bed reservations are stored in minutes relative to their own booking date.
  // Read neighbouring locks in the same transaction so concurrent overnight
  // bookings on opposite sides of midnight cannot both reserve the bed.
  async function checkAdjacentBedDays(row, interval, buffer, readDay) {
    const day = booking.dateKey(row);
    const midnight = Date.parse(day + 'T00:00:00Z');
    const first = Math.floor((interval.start - 1440 - buffer) / 1440);
    const last = Math.ceil(interval.end / 1440) - 1;
    for (let offset = first; offset <= last; offset++) {
      if (offset === 0) continue;
      const key = new Date(midnight + offset * dayMs).toISOString().slice(0,10);
      const rows = await readDay(key) || [];
      const delta = offset * 1440;
      if (rows.some(other => other && other.bookingId !== row.id && other.status !== 'declined' &&
          interval.start < Number(other.end) + delta && interval.end > Number(other.start) + delta)) {
        throw Object.assign(new Error('BED_CONFLICT'), {code:'bed-conflict',status:409,
          publicMessage:'這個床位與跨日預約的服務或整理時間重疊，請換床位或調整時間。'});
      }
    }
  }
  function windowFor(row) {
    if (!row || !['accepted', 'new'].includes(row.status)) return null;
    let start = row.startTime && Number(row.startTimestamp);
    if (!(start > 0)) {
      const day = row.startDateKey || booking.dateKey(row);
      const clock = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(row.startTime || row.time || '');
      if (!day || !clock) return null;
      start = Date.parse(day + 'T00:00:00+08:00') +
        (+clock[1] * 60 + +clock[2]) * 60000 + Number(clock[3] || 0) * 1000;
    }
    const end = start + (booking.bookingMinutes(row) + Number(row.extraMins || 0)) * 60000;
    return Number.isFinite(end) && end > start ? {start, end} : null;
  }
  function primaryId(row, employeeFor) {
    let primary = row.therapistId;
    if ((!primary || primary === 'none') && row.acceptedBy) {
      const employee = employeeFor(row.acceptedBy) || {};
      const known = roster.find(t => t.id === row.acceptedBy || t.name === (employee.name || row.acceptedByName));
      primary = employee.therapistId || known?.id || 'employee:' + row.acceptedBy;
    }
    return primary;
  }
  function staffIds(row, employeeFor) {
    return [primaryId(row,employeeFor), row.supportId].filter(id => id && id !== 'none');
  }
  function overlapping(candidate, rows) {
    const requested = windowFor(candidate);
    if (!requested) return [];
    return rows.filter(row => {
      if (candidate.id && row.id === candidate.id) return false;
      const other = windowFor(row);
      return other && requested.start < other.end && other.start < requested.end;
    });
  }
  function conflicts(candidate, rows, employeeFor) {
    return sharesStaff(candidate, overlapping(candidate, rows), employeeFor);
  }
  function sharesStaff(candidate, rows, employeeFor) {
    const ids = staffIds(candidate, employeeFor);
    return ids.length > 0 && rows.some(row =>
      staffIds(row, employeeFor).some(id => ids.includes(id)));
  }
  const intersects = (a,b) => a.start < b.end && b.start < a.end;
  const named = row => row.therapistId && row.therapistId !== 'none';
  const dateOf = slot => new Date(slot.start + taipeiOffset).toISOString().slice(0,10);

  // A flexible booking may overlap another one outside the requested interval.
  // Follow that chain so a single therapist can cover each whole appointment.
  function capacityRows(next,open){
    let span = windowFor(next);
    if (!span) return [];
    const slots = open.filter(row => !next.id || row.id !== next.id)
      .map(row => ({row,slot:windowFor(row)})).filter(entry => entry.slot);
    let changed;
    do {
      changed = false;
      for (const {row,slot} of slots) {
        if (named(row) || !intersects(span,slot)) continue;
        if (slot.start < span.start || slot.end > span.end) {
          span = {start:Math.min(span.start,slot.start),end:Math.max(span.end,slot.end)};
          changed = true;
        }
      }
    } while (changed);
    return slots.filter(entry => intersects(span,entry.slot)).map(entry => entry.row);
  }

  function clockedOutBeforeEnd(clock,date,end){
    if (clock?.clockDateKey !== date || !clock.clockOut) return false;
    const stop = parseShiftClock(clock.clockOut);
    return stop !== null && stop < end;
  }
  function hasCapacity(next,rows,employeeFor,monthFor,checkRequestedShift,clockFor){
    if (!windowFor(next)) return false;
    const occupied = new Map(roster.map(t => [t.id,[]]));
    const flexible = [];
    for (const row of [next,...rows]) {
      const slot = windowFor(row);
      const primary = primaryId(row,employeeFor);
      for (const id of [primary,row.supportId]) occupied.get(id)?.push(slot);
      // Older bookings may carry an accepting login with no roster identity.
      const fixed = occupied.has(primary);
      if (fixed && !(row === next && checkRequestedShift)) continue;
      const date = dateOf(slot), day = Number(date.slice(-2)), month = monthFor(date);
      const start = ((slot.start + taipeiOffset) % dayMs) / 60000;
      const end = start + (slot.end - slot.start) / 60000;
      // For an approved overtime order without a named therapist, find one
      // shift covering its in-hours portion. Reserve the entire actual interval.
      const clamp = minute => Math.min(customerClose, Math.max(customerOpen, minute));
      const shiftStart = row.flexibleHours === true ? clamp(start) : start;
      const shiftEnd = row.flexibleHours === true ? clamp(end) : end;
      const customer = row.custId && row.custId !== 'MANUAL' && !row.flexibleHours && !row.startTime;
      const eligible = roster.filter(t => {
        const shift = month?.[t.id]?.[day];
        const covers = customer ? onCustomerShift(shift,start,end) : onShift(shift,shiftStart,shiftEnd);
        return covers && !clockedOutBeforeEnd(clockFor?.(t.id),date,end);
      }).map(t => t.id);
      if (fixed) {
        if (!eligible.includes(primary)) return false;
      } else flexible.push({slot,eligible});
    }
    for (const job of flexible) {
      job.eligible = job.eligible.filter(id => !occupied.get(id).some(slot => intersects(slot,job.slot)));
    }
    flexible.sort((a,b) => a.eligible.length-b.eligible.length || a.slot.start-b.slot.start);
    function assign(index){
      if (index === flexible.length) return true;
      const {slot,eligible} = flexible[index];
      for (const id of eligible) {
        const assigned = occupied.get(id);
        if (assigned.some(other => intersects(slot,other))) continue;
        assigned.push(slot);
        if (assign(index+1)) return true;
        assigned.pop();
      }
      return false;
    }
    return assign(0);
  }
  // Every allocation on a business day reads and changes the same revision in its
  // booking transaction. Concurrent browser submissions retry with a fresh server query.
  async function guard(current, next, store) {
    if (!current && next.status === 'new' && next.custId && !fitsCustomerHours(next.time,booking.bookingMinutes(next))) {
      throw Object.assign(new Error('CUSTOMER_HOURS'),{code:'customer-hours',status:409,
        publicMessage:'請選擇 10:00 至 22:00 開始的時段，並確認服務總時長。'});
    }
    const slot = windowFor(next);
    if (!slot) return;
    const old = windowFor(current);
    if (old && current.status === next.status && current.therapistId === next.therapistId &&
        current.acceptedBy === next.acceptedBy && current.supportId === next.supportId &&
        current.startTime === next.startTime && old.start === slot.start && slot.end <= old.end && current.bed === next.bed) return;

    const locks = [];
    const first = Math.floor((slot.start + taipeiOffset) / dayMs);
    const last = Math.floor((slot.end - 1 + taipeiOffset) / dayMs);
    for (let day = first; day <= last; day++) {
      const key = 'staff_' + new Date(day * dayMs).toISOString().slice(0, 10);
      locks.push([key, await store.revision(key)]);
    }
    const starting = current?.status === 'accepted' && next.status === 'accepted' && !current.startTime && !!next.startTime;
    const open = await store.openBookings();
    const rows = starting
      ? open.filter(row => row.id !== next.id && row.status === 'accepted' && row.startTime && !row.endTime)
      : capacityRows(next, open);
    const employees = new Map();
    for (const row of [next, ...rows]) {
      if ((!row.therapistId || row.therapistId === 'none') && row.acceptedBy && !employees.has(row.acceptedBy)) {
        employees.set(row.acceptedBy, await store.employee(row.acceptedBy));
      }
    }
    const employeeFor = id => employees.get(id);
    if (sharesStaff(next, starting ? rows : overlapping(next, rows), employeeFor)) {
      const message = starting ? '這位師傅仍有進行中的服務，請先確認上一張單是否已切單。' : '師傅在這段時間已有預約，請改選其他師傅或時段。';
      throw Object.assign(new Error('THERAPIST_CONFLICT'), {code:'therapist-conflict', status:409, publicMessage:message});
    }
    if (!starting) {
      const checkRequestedShift = !current && next.status === 'new' && !!next.custId;
      const months = new Map();
      for (const row of [next,...rows]) {
        if (roster.some(t => t.id === primaryId(row,employeeFor)) && !(row === next && checkRequestedShift)) continue;
        const date = dateOf(windowFor(row)), key = date.slice(0,7);
        if (!months.has(key)) months.set(key,await readMonth(date,store.scheduleDoc));
      }
      const clocks = new Map();
      if (months.size) {
        await Promise.all(roster.map(async ({id}) => clocks.set(id,await store.clock(id))));
      }
      if (!hasCapacity(next,rows,employeeFor,date => months.get(date.slice(0,7)),checkRequestedShift,id => clocks.get(id))) {
        throw Object.assign(new Error('STAFF_CAPACITY'),{code:'staff-capacity',status:409,
          publicMessage:'此時段已無師傅可完整承接所選服務，請改選其他時間。'});
      }
    }
    for (const [key, revision] of locks) store.bump(key, revision + 1);
  }
  return {roster, customerOpen, customerClose, fitsCustomerHours, fullyWithinHours, onCustomerShift, checkAdjacentBedDays, windowFor, conflicts, guard, capacityRows, hasCapacity, onShift, clockedOutBeforeEnd, builtInMonth, parseShiftClock, formatShiftClock, parseShiftRange};
});
