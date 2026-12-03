import React from 'react';
import Svg, { G, Path, Rect } from 'react-native-svg';

interface PineLogoProps {
  size?: number;
  withBackground?: boolean;
  rounded?: boolean;
  strokeColor?: string;
  backgroundColor?: string;
}

const SPRUCE_SILHOUETTE_PATH =
  'M 512 196 ' +
  'C 519 258 532 326 566 376 ' +
  'C 550 374 538 368 530 358 ' +
  'C 542 396 566 430 604 452 ' +
  'C 584 452 570 446 560 436 ' +
  'L 576 462 ' +
  'C 562 460 550 452 540 440 ' +
  'C 552 480 584 514 634 534 ' +
  'C 610 536 594 530 582 520 ' +
  'L 604 548 ' +
  'C 586 546 570 536 558 524 ' +
  'L 568 546 ' +
  'C 554 542 544 532 536 518 ' +
  'C 554 564 596 600 662 622 ' +
  'C 634 624 614 618 598 606 ' +
  'L 624 636 ' +
  'C 602 634 584 624 570 610 ' +
  'L 584 636 ' +
  'C 566 630 552 618 542 602 ' +
  'C 562 652 614 692 688 714 ' +
  'C 656 718 634 712 616 698 ' +
  'L 648 730 ' +
  'C 622 728 600 716 584 700 ' +
  'L 600 732 ' +
  'C 578 724 560 710 546 692 ' +
  'C 568 746 628 788 712 808 ' +
  'C 676 816 650 812 628 798 ' +
  'L 666 832 ' +
  'C 636 830 612 818 594 800 ' +
  'L 614 834 ' +
  'C 588 826 566 810 550 788 ' +
  'L 532 786 ' +
  'L 536 904 ' +
  'L 488 904 ' +
  'L 492 786 ' +
  'L 474 788 ' +
  'C 458 810 436 826 410 834 ' +
  'L 430 800 ' +
  'C 412 818 388 830 358 832 ' +
  'L 396 798 ' +
  'C 374 812 348 816 312 808 ' +
  'C 396 788 456 746 478 692 ' +
  'C 464 710 446 724 424 732 ' +
  'L 440 700 ' +
  'C 424 716 402 728 376 730 ' +
  'L 408 698 ' +
  'C 390 712 368 718 336 714 ' +
  'C 410 692 462 652 482 602 ' +
  'C 472 618 458 630 440 636 ' +
  'L 454 610 ' +
  'C 440 624 422 634 400 636 ' +
  'L 426 606 ' +
  'C 410 618 390 624 362 622 ' +
  'C 428 600 470 564 488 518 ' +
  'C 480 532 470 542 456 546 ' +
  'L 466 524 ' +
  'C 454 536 438 546 420 548 ' +
  'L 442 520 ' +
  'C 430 530 414 536 390 534 ' +
  'C 440 514 472 480 484 440 ' +
  'C 474 452 462 460 448 462 ' +
  'L 464 436 ' +
  'C 454 446 440 452 420 452 ' +
  'C 458 430 482 396 494 358 ' +
  'C 486 368 474 374 458 376 ' +
  'C 492 326 505 258 512 196 Z';

/**
 * Spruce's signature Option 9 logo: feathered wild spruce silhouette tapering into a
 * broadcast spire with 3 symmetrical radio waves on each side, set on deep spruce green (#0D2B1D).
 * Matches assets/icon.png, assets/adaptive-icon.png, and assets/splash-icon.png.
 */
export function PineLogo({
  size = 48,
  withBackground = true,
  rounded = true,
  strokeColor = '#FFFFFF',
  backgroundColor = '#0D2B1D',
}: PineLogoProps) {
  const rx = rounded ? 220 : 0;
  return (
    <Svg width={size} height={size} viewBox="0 0 1024 1024">
      {withBackground ? (
        <Rect width="1024" height="1024" rx={rx} ry={rx} fill={backgroundColor} />
      ) : null}
      <G fill="none" stroke={strokeColor} strokeLinecap="round">
        <Path d="M 442 212 C 406 244 406 286 442 318" strokeWidth={28} />
        <Path d="M 390 166 C 330 222 330 308 390 364" strokeWidth={30} />
        <Path d="M 340 120 C 254 202 254 328 340 410" strokeWidth={30} />
        <Path d="M 582 212 C 618 244 618 286 582 318" strokeWidth={28} />
        <Path d="M 634 166 C 694 222 694 308 634 364" strokeWidth={30} />
        <Path d="M 684 120 C 770 202 770 328 684 410" strokeWidth={30} />
      </G>
      <Path d={SPRUCE_SILHOUETTE_PATH} fill={strokeColor} />
    </Svg>
  );
}
