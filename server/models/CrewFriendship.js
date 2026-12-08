import mongoose from 'mongoose';

// Two riders in each other's Crew (services/crew.service.js). One document per pair: `requester`
// sent the request, `addressee` accepts or declines it. Declining or removing deletes the
// document, so the pair can try again later.
const crewFriendshipSchema = new mongoose.Schema(
  {
    requester: { type: mongoose.Schema.Types.ObjectId, ref: 'DeliveryPartner', required: true },
    addressee: { type: mongoose.Schema.Types.ObjectId, ref: 'DeliveryPartner', required: true },
    status: { type: String, enum: ['pending', 'accepted'], default: 'pending' },
    acceptedAt: { type: Date, default: null },
    // Day keys (YYYY-MM-DD, IST) of the last cheer each side sent — one cheer per friend per day.
    requesterCheeredOn: { type: String, default: null },
    addresseeCheeredOn: { type: String, default: null },
  },
  { timestamps: true }
);

// `pairKey` = the two ids sorted and joined, so A→B and B→A can't both exist.
crewFriendshipSchema.add({ pairKey: { type: String, required: true } });
crewFriendshipSchema.index({ pairKey: 1 }, { unique: true });
crewFriendshipSchema.index({ requester: 1, status: 1 });
crewFriendshipSchema.index({ addressee: 1, status: 1 });

export const pairKeyOf = (a, b) => [String(a), String(b)].sort().join(':');

export default mongoose.model('CrewFriendship', crewFriendshipSchema);
