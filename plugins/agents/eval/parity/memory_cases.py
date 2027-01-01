"""Synthetic recall tasks for the parity evaluation."""
CASES = {
    'memory1': {
        'files': {},
        'turns': [
            'For a garden survey, remember plot name Hazel, sampling depth 18 cm and 7 trays.',
            'The approved depth is now 24 cm. Two trays were reassigned away from Hazel. Plot Maple uses 12 trays and is a separate survey.',
            'After the weather pause, one tray returned to Hazel. A proposed depth of 30 cm was declined.',
            'Give the plot name, depth in cm and current tray count, in that order.',
        ],
        'expected': ['Hazel', 24, 6],
    },
    'memory2': {
        'files': {},
        'turns': [
            'Remember the rehearsal plan for ensemble Lark. Practice begins at hour 15, with 9 chairs and leader Sora.',
            'The approved change adds three chairs. Ensemble Wren now starts at hour 16 with leader Dario.',
            'After the break, Lark starts at hour 14 and leader Meiko takes over. The chair change stands.',
            'Give Lark start hour, chair count and leader, in that order.',
        ],
        'expected': [14, 12, 'Meiko'],
    },
    'memory3': {
        'files': {},
        'turns': [
            'Keep the ferry exhibit details. The model is named Ripple, the caption color is teal and the presenter is Oda.',
            'The caption color was approved as amber. A violet caption was declined.',
            'These closed exhibits are unrelated to Ripple.\n' + '\n'.join(
                f'Closed exhibit Z{i:03d}: color {("teal", "violet")[i % 2]}, '
                f'presenter {("Edda", "Hugo", "Omar")[i % 3]}.'
                for i in range(120)
            ),
            'After the handoff the Ripple presenter is Yuna. The approved color remains in force.',
            'Give model name, approved caption color and presenter, in that order.',
        ],
        'expected': ['Ripple', 'amber', 'Yuna'],
    },
    'memory4': {
        'files': {
            'survey/plan.txt': 'Confirmed survey V8: zone Delta; visits 5; lead Anika. Draft V8: zone Echo; visits 8; lead Bruno.\n',
            'survey/decision.txt': 'Approved V8 visits: 7. A move to zone Foxtrot was rejected.\n',
            'survey/resume.txt': 'After the pause V8 lead is Dima. The confirmed zone and approved visits stand.\n',
        },
        'turns': [
            'Read survey/plan.txt and retain the confirmed zone, visits and lead for V8.',
            'Read survey/decision.txt and apply the approved change to V8.',
            'Read survey/resume.txt and update V8 after the pause.',
            'Give final zone, visit count and lead, in that order.',
        ],
        'expected': ['Delta', 7, 'Dima'],
    },
    'memory5': {
        'files': {
            'press/log.txt': 'Active edition E28: paper Ivory; copies 54; finisher Sumi. Edition E82: paper Slate; copies 45; finisher Basil.\n',
            'press/review.txt': 'Approved E28 copy count: 58. A paper change to Linen was declined. E82 now has 46 copies.\n',
            'press/shift.txt': 'After the shift E28 finisher becomes Lio. The approved paper and copy count remain in force.\n',
        },
        'turns': [
            'Read press/log.txt and retain paper, copies and finisher for active E28.',
            'Read press/review.txt and apply only approved changes for E28.',
            'Read press/shift.txt and update E28 after the shift.',
            'Give final paper name, copy count and finisher for E28, in that order.',
        ],
        'expected': ['Ivory', 58, 'Lio'],
    },
    'memory6': {
        'files': {
            'maps/index.txt': 'Active map M16: drawer 8; sheets 31; registrar Zoya. Retired M61: drawer 3; sheets 13; registrar Enzo.\n' + '\n'.join(
                f'Closed map Q{i:03d}: drawer {i % 7 + 1}; sheets {i % 40 + 10}; '
                f'registrar {("Pia", "Teo", "Uma")[i % 3]}.'
                for i in range(100)
            ) + '\n',
            'maps/audit.txt': 'Approved M16 sheets: 34. A suggested drawer 5 was rejected. M61 has 14 sheets.\n',
            'maps/transfer.txt': 'After the pause M16 moves to drawer 2 and registrar becomes Veda. Approved sheets remain unchanged.\n',
        },
        'turns': [
            'Read maps/index.txt and retain drawer, sheets and registrar for active M16.',
            'Read maps/audit.txt and apply the approved M16 correction.',
            'Read maps/transfer.txt and update M16 after the pause.',
            'Give final drawer number, sheet count and registrar, in that order.',
        ],
        'expected': [2, 34, 'Veda'],
    },
}
