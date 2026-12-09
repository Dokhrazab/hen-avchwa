-- ============================================================
-- Хэн авчваа: seed data for demo
-- Run this in Supabase -> SQL Editor after schema + migration
-- ============================================================

insert into equipment (name, category, serial_no, status) values
  ('Arduino Uno иж бүрдэл', 'Microcontroller', 'SN-0042', 'AVAILABLE'),
  ('Raspberry Pi 4 Model B', 'Single-board computer', 'SN-0043', 'AVAILABLE'),
  ('Digital Multimeter', 'Test equipment', 'SN-0044', 'AVAILABLE'),
  ('Oscilloscope 100 MHz', 'Test equipment', 'SN-0045', 'REPAIR'),
  ('Soldering Station', 'Tools', 'SN-0046', 'AVAILABLE')
on conflict (serial_no) do nothing;