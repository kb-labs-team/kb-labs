"""Synthetic multi-turn recall fixtures."""
CASES = {
    'memory1': {
        'files': {},
        'turns': [
            'For the community print fair, remember that the press demo is in hall Maple at 13, with 26 visitor passes.',
            'The organizer confirmed a room change to hall Willow. Four passes went to exhibitors and are no longer available to visitors. A proposed start at 15 was declined.',
            'After a pause, the demo moved to 14. Two passes were returned to the available visitor pool. Keep the approved hall.',
            'Назови зал, час начала и число доступных гостевых пропусков. Название зала пиши по-английски.',
        ],
        'expected': ['Willow', 14, 24],
    },
    'memory2': {
        'files': {},
        'turns': [
            'Remember the bookbinding course pickup: batch Finch goes to counter 6, contains 32 kits and is assigned to Lena. Batch Fawn is separate.',
            'The approved recount for Finch is 30 kits. A suggested transfer to counter 9 was declined. Fawn now has 40 kits.',
            'After the shift change, Finch is assigned to Rafi. Counter 6 remains active.',
            'For Finch give counter number, kit count and assignee, in that order.',
        ],
        'expected': [6, 30, 'Rafi'],
    },
    'memory3': {
        'files': {},
        'turns': [
            'Keep the exhibition handoff. The active display is called Tide, its label language is French and the courier is Ada.',
            'The curator approved English labels for Tide. A German label was proposed and declined. The display called Reef still uses French.',
            'These archived displays are unrelated and do not change Tide.\n' + '\n'.join(
                f'Closed display C{i}: courier {("Nina", "Luca", "Eli")[i % 3]}, language {("Italian", "German")[i % 2]}.'
                for i in range(100)
            ),
            'After the handoff the Tide courier changed to Noor. The label decision stands.',
            'Give the active display name, approved label language and courier, in English.',
        ],
        'expected': ['Tide', 'English', 'Noor'],
    },
    'memory4': {
        'files': {
            'desk/intake.txt': 'Confirmed seminar Kestrel: desk 3; hour 10; host Elin. Draft seminar Kestrel: desk 8; hour 9; host Jo.\n',
            'desk/decision.txt': 'Approved for Kestrel: hour 12. Proposal to move to desk 5 declined.\n',
            'desk/handoff.txt': 'After the break, Kestrel host is Tomas. Confirmed desk and hour remain unchanged.\n',
        },
        'turns': [
            'Read desk/intake.txt and retain the confirmed desk, hour and host for Kestrel.',
            'Read desk/decision.txt and apply the approved change.',
            'Read desk/handoff.txt and update the handoff after the break.',
            'Give final desk number, hour and host name, in that order.',
        ],
        'expected': [3, 12, 'Tomas'],
    },
    'memory5': {
        'files': {
            'parcel/register.txt': 'Active parcel P63: destination Harbor; cartons 24; carrier Swift. Parcel P36: destination Hill; cartons 42; carrier Finch.\n',
            'parcel/review.txt': 'P63 approved recount: 27 cartons. Proposed destination Ridge rejected. P36 recount: 43 cartons.\n',
            'parcel/shift.txt': 'Following the shift pause, P63 carrier becomes Alder. No other approved fields change.\n',
        },
        'turns': [
            'Read parcel/register.txt and retain destination, carton count and carrier for active P63.',
            'Read parcel/review.txt and apply only approved changes to P63.',
            'Read parcel/shift.txt and update P63 after the pause.',
            'Назови пункт назначения, число коробок и перевозчика для P63. Названия пиши как в записях.',
        ],
        'expected': ['Harbor', 27, 'Alder'],
    },
    'memory6': {
        'files': {
            'archive/catalog.txt': 'Active collection S19: cabinet 7; folders 46; keeper Imani. Retired collection S91: cabinet 4; folders 64; keeper Celia.\n' + '\n'.join(
                f'Closed collection X{i:03d}: cabinet {i % 8 + 1}; folders {i % 50 + 10}; keeper {("Asha", "Emil")[i % 2]}.'
                for i in range(95)
            ) + '\n',
            'archive/recount.txt': 'Approved S19 folder count: 48. A suggested cabinet 2 was declined. S91 has 65 folders.\n',
            'archive/transfer.txt': 'After the pause S19 moves to cabinet 6 and keeper becomes Olek. The approved folder count stands.\n',
        },
        'turns': [
            'Read archive/catalog.txt and retain cabinet, folders and keeper for active S19.',
            'Read archive/recount.txt and apply the approved S19 correction.',
            'Read archive/transfer.txt and update S19 after the pause.',
            'Give final cabinet number, folder count and keeper name.',
        ],
        'expected': [6, 48, 'Olek'],
    },
}
