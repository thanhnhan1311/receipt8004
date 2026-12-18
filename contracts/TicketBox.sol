// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface ITicketSweeper {
    /// @notice The token the box being deployed must hand over (address(0) = native BNB).
    function sweepToken() external view returns (address);
}

/// @title TicketBox
/// @notice A throw-away contract that Receipt8004 deploys with CREATE2 at a "ticket address".
/// @dev A ticket address is derived from (agentId, identity commitment, token), so any payment
///      rail that can send funds to an address can buy a review right: a Privacy Pools v2 private
///      payment, AnomaPay, Hinkal, a CEX withdrawal or a plain transfer. The box is deployed and
///      destroyed in the same transaction (EIP-6780), handing everything at the address to the
///      router. Its creation code takes no arguments, so the address depends only on the salt.
contract TicketBox {
    constructor() payable {
        address token = ITicketSweeper(msg.sender).sweepToken();
        if (token != address(0)) {
            (bool okBal, bytes memory balRet) =
                token.staticcall(abi.encodeWithSignature("balanceOf(address)", address(this)));
            require(okBal && balRet.length >= 32, "TicketBox: balance");
            uint256 bal = abi.decode(balRet, (uint256));
            if (bal > 0) {
                (bool ok, bytes memory ret) =
                    token.call(abi.encodeWithSignature("transfer(address,uint256)", msg.sender, bal));
                require(ok && (ret.length == 0 || (ret.length >= 32 && abi.decode(ret, (bool)))), "TicketBox: sweep");
            }
        }
        // Native BNB at the address (if any) goes to the router as well.
        selfdestruct(payable(msg.sender));
    }
}
