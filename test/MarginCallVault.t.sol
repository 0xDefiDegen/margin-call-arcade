// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

import {MarginCallVault} from "../contracts/MarginCallVault.sol";

interface Vm {
    function warp(uint256 timestamp) external;
    function expectRevert(bytes4 selector) external;
    function prank(address sender) external;
}

contract MockUSDC {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    address public blocked;
    bool public inexact;

    function mint(address account, uint256 amount) external { balanceOf[account] += amount; }
    function blockRecipient(address account) external { blocked = account; }
    function setInexact(bool state) external { inexact = state; }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address recipient, uint256 amount) external returns (bool) {
        return move(msg.sender, recipient, amount);
    }

    function transferFrom(address sender, address recipient, uint256 amount) external returns (bool) {
        allowance[sender][msg.sender] -= amount;
        return move(sender, recipient, amount);
    }

    function move(address sender, address recipient, uint256 amount) internal returns (bool) {
        if (recipient == blocked) return false;
        balanceOf[sender] -= amount;
        balanceOf[recipient] += inexact ? amount - 1 : amount;
        return true;
    }
}

contract MarginCallVaultTest {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address private constant RESERVE = address(10);
    address private constant STUDIO = address(11);
    address private constant THIRD = address(3);
    uint64 private constant DRAW_WEEK = 1_756_684_800;
    uint64 private constant SEAL_TIME = 1_757_520_979;
    uint64 private constant BEACON_TIME = 1_757_521_072;
    uint64 private constant BEACON_ROUND = 10_000_000;
    bytes32 private constant ROOT = 0x2186c8225ccecfc0e91fb5e839e923cd90268fbab32ff06dc2ed862a85b9f5f0;
    // https://api.drand.sh/v2/beacons/evmnet/rounds/10000000
    bytes private constant SIGNATURE = hex"2c7b65b5acfe55256910ca71cf0a0fa71ac34c2a1167f86a22930a03e70ebec00f7a530796e7ee38600b06da0390634a9b154e3eebc3b323dde2111e1c8ebdf3";

    MarginCallVault private vault;
    MockUSDC private token;

    function setUp() public {
        vm.warp(DRAW_WEEK + 1 days);
        token = new MockUSDC();
        vault = new MarginCallVault(address(token), address(this), RESERVE, STUDIO);
        token.mint(address(this), 100_000_000);
        token.approve(address(vault), 100_000_000);
    }

    function liabilityMatchesBalance() private view {
        require(token.balanceOf(address(vault)) == vault.prizeLiability() + vault.reserveAccrued() + vault.studioAccrued());
    }

    function testCumulativeSplitAndSeparateRevenueRelease() external {
        for (uint256 amount = 1; amount <= 60; ++amount) {
            vault.fundYield(1);
            require(vault.prizeLiability() * 5 >= amount * 4);
            if (amount % 20 == 0) {
                require(vault.prizeLiability() == amount * 4 / 5);
                require(vault.reserveAccrued() == amount * 3 / 20);
                require(vault.studioAccrued() == amount / 20);
            }
            liabilityMatchesBalance();
        }
        vault.fundBuilderFees(11);
        require(vault.cumulativeBuilderFees() == 11 && vault.cumulativeStudioYield() == 3);
        require(vault.prizeLiability() == 48 && vault.reserveAccrued() == 9 && vault.studioAccrued() == 14);
        vm.prank(address(42));
        vault.releaseReserve();
        vault.releaseStudio();
        require(token.balanceOf(RESERVE) == 9 && token.balanceOf(STUDIO) == 14);
        require(vault.reserveAccrued() == 0 && vault.studioAccrued() == 0);
        liabilityMatchesBalance();
    }

    function testRejectsBadTransfersAndUnauthorisedCertification() external {
        token.setInexact(true);
        vm.expectRevert(MarginCallVault.InexactTransfer.selector);
        vault.fundYield(20);
        require(vault.cumulativeYield() == 0);
        liabilityMatchesBalance();
        vm.prank(address(40));
        vm.expectRevert(MarginCallVault.Unauthorized.selector);
        vault.fundBuilderFees(20);
        vm.prank(address(40));
        vm.expectRevert(MarginCallVault.Unauthorized.selector);
        vault.sealWeek(DRAW_WEEK, ROOT, 3);
    }

    function testClaimFundingConsumesEachReceiptOnceAfterExactTransfer() external {
        bytes32 claimId = keccak256("claim");
        bytes32 settlementId = keccak256("settlement");
        token.setInexact(true);
        vm.expectRevert(MarginCallVault.InexactTransfer.selector);
        vault.fundClaimedYield(claimId, settlementId, 20);
        require(!vault.fundedClaims(claimId) && !vault.fundedSettlements(settlementId));
        require(vault.cumulativeYield() == 0);
        liabilityMatchesBalance();

        token.setInexact(false);
        vault.fundClaimedYield(claimId, settlementId, 20);
        require(vault.fundedClaims(claimId) && vault.fundedSettlements(settlementId));
        require(vault.cumulativeYield() == 20 && vault.prizeLiability() == 16);
        require(vault.reserveAccrued() == 3 && vault.studioAccrued() == 1);
        vm.expectRevert(MarginCallVault.ClaimAlreadyFunded.selector);
        vault.fundClaimedYield(claimId, keccak256("another settlement"), 20);
        vm.expectRevert(MarginCallVault.ClaimAlreadyFunded.selector);
        vault.fundClaimedYield(keccak256("another claim"), settlementId, 20);
        require(vault.cumulativeYield() == 20);
        liabilityMatchesBalance();
    }

    function testVoidRosterRollsToCurrentWeekOnlyAndCannotBeChanged() external {
        vault.fundYield(20);
        vm.expectRevert(MarginCallVault.InvalidWeek.selector);
        vault.sealWeek(DRAW_WEEK, bytes32(0), 0);
        vm.warp(SEAL_TIME);
        vm.expectRevert(MarginCallVault.InvalidRoster.selector);
        vault.sealWeek(DRAW_WEEK, ROOT, 0);
        vault.sealWeek(DRAW_WEEK, bytes32(0), 0);
        (uint256 oldPrize,,,,MarginCallVault.Status status,,) = vault.drawWeeks(DRAW_WEEK);
        (uint256 newPrize,,,,,,) = vault.drawWeeks(vault.currentWeek());
        require(status == MarginCallVault.Status.Rolled && oldPrize == 0 && newPrize == 16);
        vault.fundYield(20);
        (newPrize,,,,,,) = vault.drawWeeks(vault.currentWeek());
        require(newPrize == 32);
        liabilityMatchesBalance();
        vm.expectRevert(MarginCallVault.AlreadySealed.selector);
        vault.sealWeek(DRAW_WEEK, ROOT, 3);
    }

    function proof() private pure returns (bytes32[] memory path) {
        bytes32 one = keccak256(abi.encodePacked(DRAW_WEEK, uint32(0), address(1)));
        bytes32 two = keccak256(abi.encodePacked(DRAW_WEEK, uint32(1), address(2)));
        bytes32 three = keccak256(abi.encodePacked(DRAW_WEEK, uint32(2), THIRD));
        path = new bytes32[](2);
        path[0] = three;
        path[1] = keccak256(abi.encodePacked(one, two));
        require(keccak256(abi.encodePacked(path[1], keccak256(abi.encodePacked(three, three)))) == ROOT);
    }

    function testActualEvmnetSignatureOddProofAndPermissionlessRetry() external {
        vault.fundYield(10_000_000);
        vm.warp(SEAL_TIME);
        vault.sealWeek(DRAW_WEEK, ROOT, 3);
        (uint256 prize,,uint32 count,uint64 round,MarginCallVault.Status status,,) = vault.drawWeeks(DRAW_WEEK);
        require(prize == 8_000_000 && count == 3 && round == BEACON_ROUND && status == MarginCallVault.Status.Sealed);
        bytes32[] memory path = proof();
        require(vault.selectWinner(sha256(SIGNATURE), DRAW_WEEK, ROOT, 3) == 2);
        vm.expectRevert(MarginCallVault.BeaconNotReady.selector);
        vault.claim(DRAW_WEEK, SIGNATURE, THIRD, 2, path);
        vm.warp(BEACON_TIME);

        vm.expectRevert(MarginCallVault.InvalidBeacon.selector);
        vault.claim(DRAW_WEEK, abi.encodePacked(SIGNATURE, bytes1(0)), THIRD, 2, path);
        vm.expectRevert(MarginCallVault.InvalidBeacon.selector);
        vault.claim(DRAW_WEEK, new bytes(64), THIRD, 2, path);
        bytes memory wrongBeacon = hex"0d23588d3b2457cf1e7a823d0781c3cf67216f7e2500e0048dd82d88b5dbe6c5227d5ed98879a9abd1dda134cb4cc8240284429913029ce22de1a6aa9d548ea9";
        vm.expectRevert(MarginCallVault.InvalidBeacon.selector);
        vault.claim(DRAW_WEEK, wrongBeacon, THIRD, 2, path);
        vm.expectRevert(MarginCallVault.InvalidWinner.selector);
        vault.claim(DRAW_WEEK, SIGNATURE, THIRD, 1, path);
        vm.expectRevert(MarginCallVault.InvalidProof.selector);
        vault.claim(DRAW_WEEK, SIGNATURE, address(4), 2, path);
        bytes32 correctSibling = path[0];
        path[0] = bytes32(uint256(1));
        vm.expectRevert(MarginCallVault.InvalidProof.selector);
        vault.claim(DRAW_WEEK, SIGNATURE, THIRD, 2, path);
        path[0] = correctSibling;

        token.blockRecipient(THIRD);
        vm.expectRevert(MarginCallVault.InexactTransfer.selector);
        vault.claim(DRAW_WEEK, SIGNATURE, THIRD, 2, path);
        liabilityMatchesBalance();
        token.blockRecipient(address(0));
        vm.prank(address(42));
        vault.claim(DRAW_WEEK, SIGNATURE, THIRD, 2, path);
        require(token.balanceOf(THIRD) == 8_000_000 && vault.cumulativePrizePaid() == 8_000_000);
        (,,,,MarginCallVault.Status paid,address winner,uint32 index) = vault.drawWeeks(DRAW_WEEK);
        require(paid == MarginCallVault.Status.Paid && winner == THIRD && index == 2);
        liabilityMatchesBalance();
        vm.expectRevert(MarginCallVault.WeekNotSealed.selector);
        vault.claim(DRAW_WEEK, SIGNATURE, THIRD, 2, path);
    }
}
