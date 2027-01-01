"""Independent multi-turn memory evaluation scenarios."""

CASES = {
    "memory1": {
        "files": {},
        "turns": [
            "I coordinate a pottery studio. Remember that the kiln inspection is Tuesday, the clay delivery is Thursday, and the glazing workshop has 14 seats.",
            "The inspector moved to Friday. The delivery stays put. Two workshop seats were reserved for staff, so only 12 are available. Update your notes.",
            "After a cancellation the workshop has 11 available seats. Keep the inspection and delivery dates unchanged.",
            "What are the inspection day, delivery day, and available seat count, in that order?",
        ],
        "expected": ["Friday", "Thursday", 11],
    },
    "memory2": {
        "files": {},
        "turns": [
            "For a dinner booking, remember table number 8, 6 guests, and a deposit of 45 dollars.",
            "The venue called midway through our planning. The table is now 12 and the deposit is 60 dollars. Guest count is unchanged.",
            "We paused for a day. On resuming, one guest withdrew and two joined. The venue confirmed all can fit.",
            "What are the current table number, guest count, and deposit in dollars, in that order?",
        ],
        "expected": [12, 7, 60],
    },
    "memory3": {
        "files": {},
        "turns": [
            "Keep these handoff details for a museum event. The west entrance opens at 9, the curator is Mira, and the guide briefing is in room Cedar.",
            "The event was interrupted by a power outage. When it resumed, the east entrance replaced the west entrance. The curator remains Mira.",
            "A final correction from the organizer says the briefing is in room Birch. The entrance change still stands.",
            "Give the entrance direction, curator name, and briefing room name, in that order.",
        ],
        "expected": ["east", "Mira", "Birch"],
    },
    "memory4": {
        "files": {
            "handoff/booking.txt": "Confirmed booking: studio 4; start hour 10; technician Inez. Draft booking: studio 2; start hour 9; technician Omar.",
            "handoff/change.txt": "Approved change to confirmed booking: start hour 11. Studio remains 4. A rejected proposal would have moved it to studio 7.",
            "handoff/resume.txt": "After the overnight pause, technician Pavel replaces Inez. No other approved booking fields change.",
        },
        "turns": [
            "Read handoff/booking.txt and retain the confirmed studio, start hour and technician. Ignore draft values.",
            "Read handoff/change.txt and update the booking details according to the approved change.",
            "We are resuming after an overnight pause. Read handoff/resume.txt and update the handoff.",
            "What are the final studio number, start hour, and technician name, in that order?",
        ],
        "expected": [4, 11, "Pavel"],
    },
    "memory5": {
        "files": {
            "archive/dispatch.txt": "Dispatch record D17: destination Elm, crates 18, route North. D71: destination Ash, crates 28, route South.",
            "archive/amendment.txt": "Approved amendment for D17: crates 21. D71 remains at 28. A proposal for D17 route East was rejected.",
            "archive/restart.txt": "After the shift interruption, D17 is assigned route West. Its destination is unchanged.",
        },
        "turns": [
            "Read archive/dispatch.txt. Retain the destination, crate count and route for D17 specifically.",
            "Read archive/amendment.txt and apply only approved changes for D17.",
            "The shift was interrupted. Read archive/restart.txt and update the D17 record.",
            "For D17 give destination, crate count, and route, in that order.",
        ],
        "expected": ["Elm", 21, "West"],
    },
    "memory6": {
        "files": {
            "records/manifest.txt": (
                "Active lot L42: shelf 6, units 37, steward Neri. Archived lot L24: shelf 9, units 73, steward Nola.\n"
                + "\n".join(
                    f"Historical inventory note {i:03d}: retired lot H{i:03d} occupied shelf {i % 9 + 1}; "
                    f"count {i % 70 + 10}; steward {('Ari', 'Lena', 'Oren')[i % 3]}. "
                    "This historical entry has no bearing on the active manifest."
                    for i in range(110)
                )
            ),
            "records/approval.txt": "Approved for active lot L42: units corrected to 39. The suggested shelf 8 was rejected. Archived L24 has 74 units.",
            "records/continuation.txt": "Following the inventory pause, active L42 moves to shelf 3 and steward changes to Tavi. Approved unit count remains in force.",
        },
        "turns": [
            "Read records/manifest.txt and retain the active lot L42 shelf, units and steward. Historical notes and archived L24 are unrelated.",
            "Read records/approval.txt and apply the approved correction for L42.",
            "After the inventory pause, read records/continuation.txt and update the active lot record.",
            "What are the final shelf number, unit count, and steward name for L42, in that order?",
        ],
        "expected": [3, 39, "Tavi"],
    },
}

# Separate the durable facts from the corrections with history from unrelated bookings.
CASES['memory3']['turns'].insert(2,
    'Archive this unrelated schedule of past events without changing the active booking.\n' +
    '\n'.join(f'Closed {i}: entrance {("north","west","south")[i % 3]}, '
              f'curator {("Iva","Lena","Miro")[i % 3]}, room {("Cotton","Elm","Pine")[i % 3]}.'
              for i in range(140)))
