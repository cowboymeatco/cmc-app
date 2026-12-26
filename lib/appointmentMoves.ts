// Moving a whole booking to another kill day. Shared by the booking form's save
// (PATCH /api/appointments) and the Harvest Calendar's drag and drop
// (POST /api/appointments/move).
import { supabaseAdmin } from '@/lib/supabaseAdmin'

// Moving a booking moves its carcasses with it.
//
// Part A seeds a harvest_log row per head as soon as the booking is on a day,
// and that row carries its own harvest_date. Rescheduling the appointment left
// those rows behind, so an animal taken off the schedule went on standing in
// Part B of a kill day it was no longer part of (Jill, 2026-08-25 - Wibaux
// Belles was still on the 8/25 list after the booking moved to 9/3).
//
// A row that has real harvest data on it stays put: weights, a knock time or a
// finished Part B mean the animal was killed that day, and a kill record is a
// record of a day, not of a booking. Same test the Harvest Log's delete guard
// uses before it warns.
export async function moveCarcasses(apptId: string, toDate: string) {
  try {
    const { data: logs } = await supabaseAdmin
      .from('harvest_log')
      .select('id, hot_carcass_weight_lbs, live_weight_lbs, part_b_complete, knock_time')
      .eq('appointment_id', apptId)

    const unharvested = (logs ?? []).filter(l =>
      l.hot_carcass_weight_lbs == null && l.live_weight_lbs == null && !l.part_b_complete && !l.knock_time)
    if (unharvested.length === 0) return

    await supabaseAdmin
      .from('harvest_log')
      .update({ harvest_date: toDate })
      .in('id', unharvested.map(l => l.id))
  } catch {
    // Same rule as the roll log: the booking's move is what matters.
  }
}
