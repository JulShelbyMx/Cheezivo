// src/models/reminder.js
import mongoose from 'mongoose';

// Custom embed template saved by a user
const reminderEmbedTemplateSchema = new mongoose.Schema({
  userId:    { type: String, required: true },
  name:      { type: String, required: true },  // auto-named "Embed #1", "Embed #2" etc
  color:     { type: String, default: '#F5C542' },
  title:     String,
  description: String,
  footer:    String,
  thumbnail: String,
  image:     String,
  createdAt: { type: Date, default: Date.now },
});
reminderEmbedTemplateSchema.index({ userId: 1, name: 1 }, { unique: true });
export const ReminderEmbedTemplate = mongoose.model('ReminderEmbedTemplate', reminderEmbedTemplateSchema);

// A reminder
const reminderSchema = new mongoose.Schema({
  userId:    { type: String, required: true },
  guildId:   String,
  channelId: String,         // channel to ping in (DM if null)
  content:   { type: String, required: true },  // reminder text
  fireAt:    { type: Date, required: true },     // next fire time
  // Repeat config
  repeat:    { type: Boolean, default: false },
  repeatType: { type: String, enum: ['daily', 'weekly', 'custom'], default: null },
  repeatDays: [Number],      // 0=Sun,1=Mon...6=Sat for weekly
  repeatEndAt: Date,         // stop repeating after this date
  // Embed config
  embedType: { type: String, enum: ['default', 'custom'], default: 'default' },
  embedTemplateId: String,   // ref to ReminderEmbedTemplate._id if custom
  // State
  active:    { type: Boolean, default: true },
  createdAt: { type: Date, default: Date.now },
});
reminderSchema.index({ fireAt: 1, active: 1 });
export const Reminder = mongoose.model('Reminder', reminderSchema);
